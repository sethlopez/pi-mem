/**
 * A moved repository gets a new project ID, and its memory stays under the old one. The root
 * commit tells them apart from an unrelated project: `relinkCandidate` finds the old directory,
 * and `relink` moves it to the new ID and keeps the old path as an alias.
 */

import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { exists, readText } from "./fsutil.ts";
import { encodeRoot } from "./project.ts";
import { type ProjectMeta, readMeta, type Store, writeMetaFile } from "./store.ts";

/**
 * Whether the project directory holds memory worth keeping: entries, records, flags, or archives.
 * `sessions.jsonl`, `counters.json`, and `meta.json` do not count: every session start writes them.
 */
async function hasMemory(store: Store, id: string): Promise<boolean> {
	const dir = join(store.root, "projects", id);
	for (const name of ["entries", "records", "flags.jsonl"]) if (await exists(join(dir, name))) return true;
	return exists(join(store.root, "archive", "projects", id));
}

/**
 * The old project this one was moved from: same root commit, a root path that no longer exists,
 * and memory to move. Undefined when this project already has memory.
 */
export async function relinkCandidate(store: Store, rootCommit: string | undefined): Promise<{ id: string; meta: ProjectMeta } | undefined> {
	if (!store.projectId || !rootCommit || (await hasMemory(store, store.projectId))) return undefined;
	let ids: string[];
	try {
		ids = await fs.readdir(join(store.root, "projects"));
	} catch {
		return undefined;
	}
	for (const id of ids.sort()) {
		if (id === store.projectId) continue;
		const meta = await readMeta(store, id);
		if (!meta || meta.rootCommit !== rootCommit || (await exists(meta.root))) continue;
		if (await hasMemory(store, id)) return { id, meta };
	}
	return undefined;
}

export interface RelinkResult {
	ok: boolean;
	text: string;
	from?: string;
}

/**
 * Moves the memory of the project at `oldPath` to this project's ID. Refuses when this project
 * already has memory, so nothing is merged or overwritten.
 */
export async function relink(store: Store, oldPath: string, newRoot: string): Promise<RelinkResult> {
	if (!store.projectId) return { ok: false, text: "there is no project here" };
	if (store.readOnlyFormat) return { ok: false, text: "memory is read-only (written by a newer version of this extension)" };
	const target = store.projectId;
	const path = resolve(oldPath.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
	const ids = await fs.readdir(join(store.root, "projects")).catch(() => [] as string[]);
	let from: string | undefined;
	for (const id of ids) {
		if (id === target) continue;
		const meta = await readMeta(store, id);
		if (meta && (meta.root === path || meta.aliases.includes(path))) from = id;
	}
	from ??= ids.includes(encodeRoot(path)) && encodeRoot(path) !== target ? encodeRoot(path) : undefined;
	if (!from) return { ok: false, text: `no project memory for ${path}` };
	if (await hasMemory(store, target)) return { ok: false, text: `this project already has memory; move or merge the files by hand (old: projects/${from})` };
	const locks = await store.writeLocks(store.scopes());
	try {
		const oldMeta = await readMeta(store, from);
		const current = await readMeta(store, target);
		const projects = join(store.root, "projects");
		// The new directory holds only bookkeeping from sessions started here. Their session lines
		// move along, so transcript search and the review still find them; the rest is replaced.
		const newSessions = await readText(join(projects, target, "sessions.jsonl"));
		await fs.rm(join(projects, target), { recursive: true, force: true });
		await fs.rename(join(projects, from), join(projects, target));
		if (newSessions) await fs.appendFile(join(projects, target, "sessions.jsonl"), newSessions.endsWith("\n") ? newSessions : `${newSessions}\n`);
		const oldArchive = join(store.root, "archive", "projects", from);
		if (await exists(oldArchive)) {
			await fs.rm(join(store.root, "archive", "projects", target), { recursive: true, force: true });
			await fs.rename(oldArchive, join(store.root, "archive", "projects", target));
		}
		const oldRuns = join(store.root, "archive", "reviews", from);
		if (await exists(oldRuns)) await fs.rename(oldRuns, join(store.root, "archive", "reviews", target));
		const aliases = new Set(oldMeta?.aliases ?? []);
		if (oldMeta?.root) aliases.add(oldMeta.root);
		aliases.add(path);
		aliases.delete(newRoot);
		await writeMetaFile(store, target, { root: newRoot, rootCommit: current?.rootCommit ?? oldMeta?.rootCommit, aliases: [...aliases] });
	} finally {
		await locks.release();
	}
	return { ok: true, text: `moved projects/${from} to projects/${target}`, from };
}
