/**
 * Path-scoped delivery: an entry with `paths` reaches the model in the result of the first tool call
 * on the branch that touches a matching path. The prompt carries only its index line.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import { whyLine } from "./block.ts";
import type { Entry, Scope } from "./entry.ts";

export const DELIVERED_ENTRY = "pi-mem/delivered";

/** A path-scoped entry as captured when the block was built, so resume and fork deliver the same bytes. */
export interface ScopedEntry {
	slug: string;
	scope: Scope;
	paths: string[];
	/** The text appended to the tool result. */
	text: string;
}

export interface DeliveredData {
	slugs: string[];
	toolCallId: string;
}

export function scopedEntry(entry: Entry): ScopedEntry | undefined {
	if (!entry.paths || entry.paths.length === 0) return undefined;
	const meta: string[] = [entry.kind];
	if (entry.expires) meta.push(`planned end ${entry.expires.slice(0, 10)}${entry.renewable ? "" : ", fixed"}`);
	if (entry.condition) meta.push(`until ${entry.condition.replace(/\s+/g, " ").trim()}`);
	meta.push(`applies to ${entry.paths.join(", ")}`);
	const body = entry.body.trim().replace(/\n/g, "\n  ");
	return { slug: entry.slug, scope: entry.scope, paths: entry.paths, text: `- [${entry.slug}] (${meta.join("; ")})${entry.truncated ? " [truncated]" : ""}\n  ${body}${whyLine(entry)}` };
}

/** The text appended to a tool result for the entries it delivers. */
export function deliveryText(entries: ScopedEntry[]): string {
	return [
		"[private memory] This call touched a path that memory entries cover. Follow them for this session:",
		...entries.map((e) => e.text),
	].join("\n");
}

const GLOB_CHARS = /[*?[\]{}!]/;
const MATCH_OPTIONS = { dot: true, matchBase: true, nocomment: true } as const;

function expandHome(path: string): string {
	if (path === "~") return homedir();
	return path.startsWith("~/") ? `${homedir()}/${path.slice(2)}` : path;
}

/** The literal directory part of a glob: `test/integration/**` gives `test/integration`. */
export function globDirectory(glob: string): string {
	const parts = glob.split("/");
	const literal: string[] = [];
	for (const part of parts.slice(0, -1)) {
		if (GLOB_CHARS.test(part)) break;
		literal.push(part);
	}
	// A glob with no glob characters names a path itself.
	if (!GLOB_CHARS.test(glob)) return glob.replace(/\/+$/, "");
	return literal.join("/");
}

interface Where {
	/** The project root, or cwd outside a project. Relative globs are relative to it. */
	base: string;
	cwd: string;
}

/** Resolves symlinks in the longest existing prefix, so `/var/x` and `/private/var/x` agree. */
function realish(path: string): string {
	let head = path;
	const tail: string[] = [];
	for (;;) {
		try {
			return resolve(realpathSync(head), ...tail);
		} catch {
			const parent = dirname(head);
			if (parent === head) return path;
			tail.unshift(basename(head));
			head = parent;
		}
	}
}

/** The path relative to `base` with `/` separators, or undefined when it is outside. Absolute always. */
function locate(raw: string, where: Where): { rel?: string; abs: string } {
	const cleaned = expandHome(raw.replace(/^@/, ""));
	const abs = realish(resolve(isAbsolute(cleaned) ? cleaned : resolve(where.cwd, cleaned)));
	const rel = relative(where.base, abs);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { abs, rel: rel === "" ? "" : undefined };
	return { abs, rel: rel.split(sep).join("/") };
}

/** An absolute glob with symlinks in its literal directory resolved, to compare with resolved paths. */
function absoluteGlob(glob: string): string {
	const dir = globDirectory(glob);
	if (!dir) return glob;
	return `${realish(dir)}${glob.slice(dir.length)}`;
}

function globMatches(glob: string, path: { rel?: string; abs: string }): boolean {
	const expanded = expandHome(glob);
	if (isAbsolute(expanded)) return minimatch(path.abs, absoluteGlob(expanded), MATCH_OPTIONS) || minimatch(path.abs, expanded, MATCH_OPTIONS);
	return path.rel !== undefined && path.rel !== "" && minimatch(path.rel, glob.replace(/^\.\//, ""), MATCH_OPTIONS);
}

/** A file path a tool touched matches one of the entry's globs. */
export function pathMatches(globs: string[], raw: string, where: Where): boolean {
	const path = locate(raw, where);
	return globs.some((g) => globMatches(g, path));
}

/** Tokens of a shell command that might be paths. Quotes, operators, and `--flag=` prefixes are split off. */
export function commandTokens(command: string): string[] {
	return command
		.split(/[\s;|&<>()`'"=,]+/)
		.map((t) => t.replace(/^\$\(?/, ""))
		.filter((t) => t.length > 0 && !t.startsWith("-") && /[\w.~/]/.test(t));
}

/** A bash command names a path matching a glob, or the glob's directory or something under it. */
export function commandMatches(globs: string[], command: string, where: Where): boolean {
	const tokens = commandTokens(command).map((t) => locate(t, where));
	return globs.some((glob) => {
		const isAbs = isAbsolute(expandHome(glob));
		const literal = globDirectory(isAbs ? expandHome(glob) : glob.replace(/^\.\//, ""));
		const dir = isAbs && literal ? realish(literal) : literal;
		return tokens.some((path) => {
			if (globMatches(glob, path)) return true;
			if (!dir) return false;
			const target = isAbs ? path.abs : path.rel;
			return target !== undefined && (target === dir || target.startsWith(`${dir}/`));
		});
	});
}

/** The entries a tool call touches. Only `read`, `edit`, `write`, and `bash` deliver. */
export function entriesForCall(entries: ScopedEntry[], toolName: string, input: Record<string, unknown>, where: Where): ScopedEntry[] {
	if (toolName === "bash") {
		const command = input.command;
		if (typeof command !== "string") return [];
		return entries.filter((e) => commandMatches(e.paths, command, where));
	}
	if (toolName === "read" || toolName === "edit" || toolName === "write") {
		const path = input.path;
		if (typeof path !== "string" || path.length === 0) return [];
		return entries.filter((e) => pathMatches(e.paths, path, where));
	}
	return [];
}

interface BranchLike {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * Slugs already delivered on this branch, oldest entry first. A compaction resets the set, because
 * its summary may have dropped the delivered text.
 */
export function deliveredOnBranch(branch: readonly BranchLike[]): Set<string> {
	let delivered = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "compaction") delivered = new Set();
		else if (entry.type === "custom" && entry.customType === DELIVERED_ENTRY) {
			const slugs = (entry.data as Partial<DeliveredData> | undefined)?.slugs;
			if (Array.isArray(slugs)) for (const s of slugs) if (typeof s === "string") delivered.add(s);
		}
	}
	return delivered;
}
