/** File helpers: atomic writes, append-only logs, exclusive locks, and moves. */

import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";

function tempPath(target: string): string {
	return join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
}

/** Writes to a temp file in the same directory, then renames over the target. */
export async function atomicWrite(target: string, content: string): Promise<void> {
	await fs.mkdir(dirname(target), { recursive: true });
	const temp = tempPath(target);
	try {
		await fs.writeFile(temp, content, "utf8");
		await fs.rename(temp, target);
	} catch (err) {
		await fs.rm(temp, { force: true });
		throw err;
	}
}

/** Creates the target only if nothing exists there. Returns false when it already exists. */
export async function atomicCreate(target: string, content: string): Promise<boolean> {
	await fs.mkdir(dirname(target), { recursive: true });
	const temp = tempPath(target);
	await fs.writeFile(temp, content, "utf8");
	try {
		await fs.link(temp, target);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	} finally {
		await fs.rm(temp, { force: true });
	}
}

/** Appends one JSON line. Lines under the pipe buffer size land whole even with several writers. */
export async function appendJsonLine(target: string, value: unknown): Promise<void> {
	await fs.mkdir(dirname(target), { recursive: true });
	await fs.appendFile(target, `${JSON.stringify(value)}\n`, "utf8");
}

/** Reads a JSONL file, skipping lines that fail to parse, such as a torn last line. */
export async function readJsonLines<T>(target: string): Promise<T[]> {
	const text = await readText(target);
	if (text === undefined) return [];
	const out: T[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A partial line from a crashed writer.
		}
	}
	return out;
}

export async function readText(target: string): Promise<string | undefined> {
	try {
		return await fs.readFile(target, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

export async function exists(target: string): Promise<boolean> {
	try {
		await fs.access(target, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

/** Moves a file, creating the target directory. Never overwrites: fails if the target exists. */
export async function moveNoClobber(from: string, to: string): Promise<void> {
	await fs.mkdir(dirname(to), { recursive: true });
	await fs.link(from, to);
	await fs.unlink(from);
}

export async function listFiles(dir: string, suffix: string): Promise<string[]> {
	try {
		const names = await fs.readdir(dir);
		return names.filter((n) => n.endsWith(suffix) && !n.startsWith(".")).sort();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
}

const STALE_LOCK_MS = 10 * 60_000;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function lockIsStale(path: string, staleMs: number): Promise<boolean> {
	try {
		const text = await fs.readFile(path, "utf8");
		const { pid, at } = JSON.parse(text) as { pid: number; at: number };
		return Date.now() - at > staleMs || !processAlive(pid);
	} catch {
		// Unreadable or half-written: stale only if old.
		try {
			const stat = await fs.stat(path);
			return Date.now() - stat.mtimeMs > staleMs;
		} catch {
			return true;
		}
	}
}

export interface Lock {
	release(): Promise<void>;
}

/**
 * Takes an exclusive lock file (`O_EXCL`). Returns undefined when another live process holds it
 * and `waitMs` runs out. A lock left by a dead process or older than `staleMs` (10 minutes) is broken.
 */
export async function tryLock(path: string, waitMs = 0, staleMs = STALE_LOCK_MS): Promise<Lock | undefined> {
	await fs.mkdir(dirname(path), { recursive: true });
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const handle = await fs.open(path, "wx");
			await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
			await handle.close();
			let released = false;
			return {
				async release() {
					if (released) return;
					released = true;
					await fs.rm(path, { force: true });
				},
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		if (await lockIsStale(path, staleMs)) {
			await fs.rm(path, { force: true });
			continue;
		}
		if (Date.now() >= deadline) return undefined;
		await new Promise((r) => setTimeout(r, 25));
	}
}
