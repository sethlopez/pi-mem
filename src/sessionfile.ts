/**
 * Reads one past pi session file whole, for the review: the header, the active branch from the
 * leaf back to the root, and the token usage the counters added for it. Transcript search streams
 * instead; the review reads one session at a time and needs every entry on the branch.
 */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { type BranchEntry, messageText } from "./quote.ts";

export interface SessionHeader {
	id: string;
	cwd?: string;
	parentSession?: string;
}

export interface LoadedSession {
	header: SessionHeader;
	/** Root first, like `getBranch()`. */
	branch: BranchEntry[];
	/** User messages on the active branch. */
	userMessages: number;
	/** Conversation growth across every assistant message in the file, as the counters add it (see `promptGrowth`). */
	tokens: number;
	/** The newest entry's time on the branch. */
	lastAt?: string;
	/** Custom entry types anywhere in the file. */
	customTypes: Set<string>;
}

interface RawLine extends Partial<BranchEntry> {
	parentId?: string | null;
	cwd?: string;
	parentSession?: string;
	message?: BranchEntry["message"] & { usage?: TokenUsage };
}

export interface TokenUsage {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

/** The whole prompt of one model call: uncached input, cache reads, and cache writes. */
export function promptTokens(usage: TokenUsage | undefined): number {
	return (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/**
 * How many tokens the conversation grew by at one assistant reply: its prompt minus the previous
 * reply's prompt. The first reply's prompt (system prompt, tools, first message) is the baseline
 * and adds nothing. A smaller prompt, after compaction or a branch switch, adds nothing. Cache
 * expiry does not matter, because cached and uncached prompt tokens count the same.
 */
export function promptGrowth(previous: number | undefined, usage: TokenUsage | undefined): number {
	const prompt = promptTokens(usage);
	if (previous === undefined || prompt === 0) return 0;
	return Math.max(0, prompt - previous);
}

/** The sum of `promptGrowth` over assistant usages in file order. Replies with no usage are skipped. */
export function sessionTokens(usages: Iterable<TokenUsage | undefined>): number {
	let previous: number | undefined;
	let total = 0;
	for (const usage of usages) {
		const prompt = promptTokens(usage);
		if (prompt === 0) continue;
		total += promptGrowth(previous, usage);
		previous = prompt;
	}
	return total;
}

/**
 * The text of the named messages anywhere in a session file, on any branch. Undefined when the file
 * is gone or unreadable. A message missing from the map is not in the file.
 */
export async function messageTexts(file: string, ids: ReadonlySet<string>): Promise<Map<string, string> | undefined> {
	const out = new Map<string, string>();
	const stream = createReadStream(file, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			// Cheap filter before parsing: pi writes the entry ID near the start of each line.
			const id = /"id":"([^"]+)"/.exec(line.slice(0, 200))?.[1];
			if (!id || !ids.has(id) || out.has(id)) continue;
			try {
				const raw = JSON.parse(line) as RawLine;
				if (raw.type === "message" && raw.message) out.set(id, messageText(raw.message.content));
			} catch {
				// A torn line.
			}
		}
	} catch {
		return undefined;
	} finally {
		lines.close();
		stream.destroy();
	}
	return out;
}

export async function loadSession(file: string): Promise<LoadedSession | undefined> {
	const nodes = new Map<string, RawLine>();
	let header: SessionHeader | undefined;
	let leaf: string | undefined;
	const usages: TokenUsage[] = [];
	const customTypes = new Set<string>();
	const stream = createReadStream(file, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			let raw: RawLine;
			try {
				raw = JSON.parse(line) as RawLine;
			} catch {
				continue;
			}
			if (raw.type === "session") {
				if (typeof raw.id === "string") header = { id: raw.id, cwd: raw.cwd, ...(raw.parentSession ? { parentSession: raw.parentSession } : {}) };
				continue;
			}
			if (typeof raw.id !== "string") continue;
			nodes.set(raw.id, raw);
			if (raw.type === "custom" && raw.customType) customTypes.add(raw.customType);
			leaf = raw.id;
			const usage = raw.type === "message" && raw.message?.role === "assistant" ? raw.message.usage : undefined;
			if (usage) usages.push(usage);
		}
	} catch {
		return undefined;
	} finally {
		lines.close();
		stream.destroy();
	}
	if (!header) return undefined;
	const branch: BranchEntry[] = [];
	const seen = new Set<string>();
	for (let id = leaf; id && !seen.has(id); id = nodes.get(id)?.parentId ?? undefined) {
		seen.add(id);
		const n = nodes.get(id);
		if (!n) break;
		branch.push({ type: n.type ?? "", id, timestamp: n.timestamp ?? "", customType: n.customType, data: n.data, message: n.message });
	}
	branch.reverse();
	const userMessages = branch.filter((e) => e.type === "message" && e.message?.role === "user").length;
	return { header, branch, userMessages, tokens: sessionTokens(usages), lastAt: branch.at(-1)?.timestamp, customTypes };
}
