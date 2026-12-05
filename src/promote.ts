/**
 * Promotions: an entry written into a repository file (`AGENTS.md` or a file under `docs/`) as an
 * uncommitted change, or moved from project to global scope. Both always wait in the digest.
 * Code also offers a project entry for global scope when another project holds the same entry.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { promisify } from "node:util";
import { dedupeKey, type Entry } from "./entry.ts";
import { readText } from "./fsutil.ts";
import { similarity } from "./ops.ts";
import { checkStoredText } from "./safety.ts";
import { readMeta, Store } from "./store.ts";

const run = promisify(execFile);

/** The most a promotion may add to a repository file. */
export const MAX_PROMOTION_CHARS = 2_000;
/** How alike two entries in different projects must be to offer the global scope. */
export const CROSS_PROJECT_SIMILARITY = 0.5;

/**
 * A promotion target as a clean path relative to the worktree, or an error. Only `AGENTS.md` (at
 * the root or in a subdirectory) and markdown files under `docs/` are allowed.
 */
export function promotionTarget(raw: string): { path: string } | { error: string } {
	const trimmed = raw.trim().replace(/\\/g, "/");
	if (!trimmed || isAbsolute(trimmed) || trimmed.startsWith("~")) return { error: `"${raw}" is not a path inside the repository` };
	const path = posix.normalize(trimmed).replace(/^\.\//, "");
	if (path.startsWith("../") || path === "..") return { error: `"${raw}" leaves the repository` };
	if (path.split("/").some((p) => p.startsWith("."))) return { error: `"${raw}" is inside a hidden directory` };
	if (posix.basename(path) === "AGENTS.md") return { path };
	if (path.startsWith("docs/") && path.endsWith(".md")) return { path };
	return { error: `"${raw}" is not AGENTS.md or a markdown file under docs/` };
}

async function git(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await run("git", args, { cwd, timeout: 5000 });
		return stdout;
	} catch {
		return undefined;
	}
}

/** The worktree `cwd` is in, or undefined outside git. Promotions are written there. */
export async function worktreeOf(cwd: string): Promise<string | undefined> {
	const out = await git(cwd, ["rev-parse", "--show-toplevel"]);
	return out?.trim() || undefined;
}

/**
 * Why the target may not be edited now, or undefined when it may: it has unstaged changes or is
 * untracked, so a promotion would mix with the user's own edits in `git diff`.
 */
export async function targetBlocked(worktree: string, target: string): Promise<string | undefined> {
	const out = await git(worktree, ["status", "--porcelain=v1", "--untracked-files=all", "--", target]);
	if (out === undefined) return `git status failed in ${worktree}`;
	for (const line of out.split("\n")) {
		if (line.length < 3) continue;
		if (line.startsWith("??")) return `${target} is untracked; commit or remove it first`;
		if (line[1] !== " ") return `${target} has unstaged changes; commit, stage, or stash them first`;
	}
	return undefined;
}

/**
 * The file's text with `addition` added: at the end of the section under `heading` when the file
 * has that heading, else at the end of the file.
 */
export function insertPromotion(current: string | undefined, addition: string, heading?: string): string {
	const add = addition.trim();
	if (current === undefined || !current.trim()) return `${add}\n`;
	const lines = current.replace(/\s+$/, "").split("\n");
	const want = heading?.replace(/^#+\s*/, "").trim().toLowerCase();
	const at = want ? lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase() === want) : -1;
	if (at < 0) return `${lines.join("\n")}\n\n${add}\n`;
	const level = (/^#+/.exec(lines[at] as string)?.[0] ?? "#").length;
	let end = lines.length;
	for (let i = at + 1; i < lines.length; i++) {
		const m = /^(#{1,6})\s/.exec(lines[i] as string);
		if (m && (m[1] as string).length <= level) {
			end = i;
			break;
		}
	}
	let last = end;
	while (last > at + 1 && !(lines[last - 1] as string).trim()) last--;
	const before = lines.slice(0, last);
	const after = lines.slice(end);
	return `${[...before, "", add, ...(after.length > 0 ? ["", ...after] : [])].join("\n")}\n`;
}

/** Text to add to a repository file: present, not too long, and free of secrets and injection. */
export function checkPromotionText(text: string): string | undefined {
	const t = text.trim();
	if (!t) return "the text is empty";
	if (t.length > MAX_PROMOTION_CHARS) return `the text is ${t.length} characters; the limit is ${MAX_PROMOTION_CHARS}`;
	return checkStoredText({ text: t }, { injection: true });
}

/** Writes the promotion into the worktree and returns the file's new text. The caller backs the file up first. */
export async function writePromotion(worktree: string, target: string, text: string, heading?: string): Promise<string> {
	const path = join(worktree, target);
	const next = insertPromotion(await readText(path), text, heading);
	await fs.mkdir(join(path, ".."), { recursive: true });
	await fs.writeFile(path, next, "utf8");
	return next;
}

/** Relative path globs only make sense inside one project, so such an entry cannot go global. */
export function projectBoundPaths(entry: Entry): boolean {
	return (entry.paths ?? []).some((p) => !isAbsolute(p) && !p.startsWith("~/"));
}

/**
 * Project entries that another project holds too: the same text, or word sets at least half
 * alike. Each comes with the other projects' names. No model call.
 */
export async function crossProjectMatches(store: Store, entries: Entry[]): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	const mine = entries.filter((e) => e.scope === "project" && e.status === "active" && !projectBoundPaths(e));
	if (!store.projectId || mine.length === 0) return out;
	let ids: string[];
	try {
		ids = await fs.readdir(join(store.root, "projects"));
	} catch {
		return out;
	}
	for (const id of ids) {
		if (id === store.projectId) continue;
		const other = new Store(store.root, id);
		let theirs: Entry[];
		try {
			theirs = (await other.load("project")).entries.filter((e) => e.status === "active");
		} catch {
			continue;
		}
		if (theirs.length === 0) continue;
		const meta = await readMeta(other, id);
		const label = meta?.root ? posix.basename(meta.root) : id;
		for (const e of mine) {
			const key = dedupeKey(e.body);
			if (!theirs.some((t) => dedupeKey(t.body) === key || similarity(t.body, e.body) >= CROSS_PROJECT_SIMILARITY)) continue;
			const names = out.get(e.slug) ?? [];
			if (!names.includes(label)) names.push(label);
			out.set(e.slug, names);
		}
	}
	return out;
}
