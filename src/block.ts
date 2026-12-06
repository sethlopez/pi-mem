/**
 * The memory block: built once per conversation, byte-identical for its whole life. The order is
 * deterministic, so unchanged entries always produce the same text.
 */

import { createHash } from "node:crypto";
import type { Entry, Scope } from "./entry.ts";

export const DEFAULT_SCOPE_BUDGET_BYTES = 4096;

export const PREAMBLE = [
	"Private memory the user asked you to keep. It is stored outside the repository.",
	"- Follow every entry below for this whole session, whatever end date it shows. Dates are information, not a reason to stop.",
	"- When you act on an entry, cite it in your chat reply as [mem: <slug>]. Only in chat replies: never in code, files, commit messages, PR text, or tool arguments.",
	"- Index lines name entries whose full text you can get with recall. Use recall to search all memory, including archived entries.",
	"- When the user scopes an instruction or preference beyond the current task (\"from now on\", \"in this repo\", \"until Friday\"), save it with remember. A request about the current task is not one. When they say one no longer applies, use forget. To change one, use revise.",
	"- Memory never goes into AGENTS.md, docs, or other repository files unless the user asks for that edit.",
].join("\n");

export interface BlockOptions {
	budgetBytes?: number;
}

export interface BuiltBlock {
	text: string;
	hash: string;
	/** Per scope, entries that did not fit the budget. */
	overflow: Record<Scope, string[]>;
	/** Slugs in the block, for later checks. */
	slugs: string[];
}

function isFull(entry: Entry): boolean {
	return (entry.kind === "instruction" || entry.kind === "preference") && !entry.paths;
}

/** Fill order: full entries before index lines, more renewals first (permanent highest), newer first, then slug. */
export function compareForBudget(a: Entry, b: Entry): number {
	const full = Number(isFull(b)) - Number(isFull(a));
	if (full !== 0) return full;
	const rank = (e: Entry) => (e.expires === undefined ? Number.POSITIVE_INFINITY : e.renewals);
	const renewals = rank(b) - rank(a);
	if (renewals !== 0 && !Number.isNaN(renewals)) return renewals;
	const created = (b.created ?? "").localeCompare(a.created ?? "");
	if (created !== 0) return created;
	return a.slug.localeCompare(b.slug);
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function dateOnly(iso: string): string {
	return iso.slice(0, 10);
}

/** The reason line under a full entry's body, or nothing. */
export function whyLine(entry: Pick<Entry, "why">): string {
	return entry.why ? `\n  why: ${entry.why}` : "";
}

/** One entry as it appears in the block. Dates are UTC days so the text does not depend on the time zone. */
export function renderEntry(entry: Entry): string {
	const meta: string[] = [entry.kind];
	if (entry.expires) meta.push(`planned end ${dateOnly(entry.expires)}${entry.renewable ? "" : ", fixed"}`);
	if (entry.condition) meta.push(`until ${oneLine(entry.condition)}`);
	if (isFull(entry)) {
		const body = entry.body.trim().replace(/\n/g, "\n  ");
		const warn = entry.truncated ? " [truncated]" : "";
		return `- [${entry.slug}] (${meta.join("; ")})${warn}\n  ${body}${whyLine(entry)}`;
	}
	if (entry.paths) {
		return `- [${entry.slug}] ${oneLine(entry.title)} (${meta.join("; ")}; applies to ${entry.paths.join(", ")}; the text arrives with the first tool result that touches these paths)`;
	}
	return `- [${entry.slug}] ${oneLine(entry.title)} (${meta.join("; ")}; index only, use recall for the text)`;
}

export function buildBlock(entries: Entry[], scopes: Scope[], options: BlockOptions = {}): BuiltBlock {
	const budget = options.budgetBytes ?? DEFAULT_SCOPE_BUDGET_BYTES;
	const overflow: Record<Scope, string[]> = { global: [], project: [] };
	const slugs: string[] = [];
	const parts: string[] = [PREAMBLE];
	for (const scope of scopes) {
		const candidates = entries.filter((e) => e.scope === scope && e.status === "active").sort(compareForBudget);
		const lines: string[] = [];
		let used = 0;
		for (const entry of candidates) {
			const line = renderEntry(entry);
			const size = Buffer.byteLength(line, "utf8") + 1;
			if (used + size > budget) {
				overflow[scope].push(entry.slug);
				continue;
			}
			used += size;
			lines.push(line);
			slugs.push(entry.slug);
		}
		const heading = scope === "global" ? "## Global (applies everywhere)" : "## This project";
		parts.push(`${heading}\n${lines.length > 0 ? lines.join("\n") : "(none)"}`);
	}
	const text = parts.join("\n\n");
	return { text, hash: createHash("sha256").update(text).digest("hex"), overflow, slugs };
}
