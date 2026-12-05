/**
 * Evidence quotes: verify that a quote is the user's own words from one typed message on the
 * active branch, and copy the evidence fields from the session log.
 */

import { type Evidence, normalizeText, sha256 } from "./entry.ts";

export const MAX_QUOTE_CHARS = 500;
export const SHORT_QUOTE_CHARS = 20;
export const LONG_MESSAGE_LINES = 40;
export const MAX_REPLY_TO_CHARS = 200;
export const BODY_TO_QUOTE_RATIO = 4;

/** The custom entry type that marks where each submitted input came from. */
export const INPUT_MARKER = "pi-mem/input";

export interface InputMarker {
	source: "interactive" | "rpc" | "extension";
	/** sha256 of the normalized submitted text. */
	hash: string;
}

/** The minimum of a session entry this module needs. */
export interface BranchEntry {
	type: string;
	id: string;
	timestamp: string;
	customType?: string;
	data?: unknown;
	message?: { role: string; content: unknown };
}

export interface VerifiedQuote {
	ok: true;
	evidence: Evidence;
	/** The full message text, for the pending checks. */
	messageText: string;
	/** Why the entry should wait for the user, if it should. */
	pendingReasons: string[];
}

export interface RejectedQuote {
	ok: false;
	reason: string;
}

export function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
		.filter(Boolean)
		.join("\n");
}

export function markerHash(text: string): string {
	return sha256(normalizeText(text));
}

function toSecond(timestamp: string): string {
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? timestamp : date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Splits text into segments inside and outside ``` or ~~~ fences. */
function fenceSegments(text: string): Array<{ fenced: boolean; text: string }> {
	const out: Array<{ fenced: boolean; text: string }> = [];
	let fenced = false;
	let current: string[] = [];
	for (const line of text.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			out.push({ fenced, text: current.join("\n") });
			current = [];
			fenced = !fenced;
			continue;
		}
		current.push(line);
	}
	out.push({ fenced, text: current.join("\n") });
	return out;
}

/** The question the user was answering, if the assistant's previous message asked one. */
export function questionBefore(assistantText: string): string | undefined {
	const text = assistantText.trim();
	const end = text.lastIndexOf("?");
	if (end < 0) return undefined;
	const head = text.slice(0, end + 1);
	const start = Math.max(head.lastIndexOf("\n"), head.search(/[.!?][^.!?]*\?$/) + 1, 0);
	let question = normalizeText(head.slice(start));
	if (question.length > MAX_REPLY_TO_CHARS) question = `…${question.slice(-(MAX_REPLY_TO_CHARS - 1))}`;
	return question || undefined;
}

/** Was this user message typed? It must follow an input marker from the user with the same text. */
function typedMarkers(branch: BranchEntry[]): Map<number, boolean> {
	const typed = new Map<number, boolean>();
	const pending: InputMarker[] = [];
	branch.forEach((entry, index) => {
		if (entry.type === "custom" && entry.customType === INPUT_MARKER) {
			pending.push(entry.data as InputMarker);
			return;
		}
		if (entry.type !== "message" || entry.message?.role !== "user") return;
		const hash = markerHash(messageText(entry.message.content));
		const at = pending.findIndex((m) => m?.hash === hash);
		if (at < 0) {
			typed.set(index, false);
			return;
		}
		const [marker] = pending.splice(at, 1);
		typed.set(index, marker?.source !== "extension");
	});
	return typed;
}

/** IDs of the user messages on the branch that the user typed. */
export function typedMessageIds(branch: BranchEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const [index, typed] of typedMarkers(branch)) {
		const id = branch[index]?.id;
		if (typed && id) ids.add(id);
	}
	return ids;
}

export interface VerifyOptions {
	sessionId: string;
	via: Evidence["via"];
	/** The belief the quote supports, for the length check. Omit for forget and restore. */
	body?: string;
}

/**
 * Finds the quote in one user-typed message on the active branch, newest first.
 * Matching normalizes Unicode to NFC and collapses whitespace, and is case-sensitive.
 */
export function verifyQuote(branch: BranchEntry[], rawQuote: string, opts: VerifyOptions): VerifiedQuote | RejectedQuote {
	const quote = normalizeText(rawQuote);
	if (!quote) return { ok: false, reason: "quote is empty. Copy the user's exact words from one of their messages." };
	if (quote.length > MAX_QUOTE_CHARS) {
		return { ok: false, reason: `quote is ${quote.length} characters; the limit is ${MAX_QUOTE_CHARS}. Quote the shortest span that says it.` };
	}
	const typed = typedMarkers(branch);
	let untypedHit = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message" || entry.message?.role !== "user") continue;
		const text = messageText(entry.message.content);
		if (!normalizeText(text).includes(quote)) continue;
		if (!typed.get(i)) {
			untypedHit = true;
			continue;
		}
		let replyTo: string | undefined;
		for (let j = i - 1; j >= 0; j--) {
			const prev = branch[j];
			if (prev?.type !== "message") continue;
			if (prev.message?.role === "user") break;
			if (prev.message?.role === "assistant") {
				replyTo = questionBefore(messageText(prev.message.content));
				break;
			}
		}
		const evidence: Evidence = {
			via: opts.via,
			session: opts.sessionId,
			message: entry.id,
			at: toSecond(entry.timestamp),
			quote,
			...(replyTo ? { replyTo } : {}),
			messageHash: sha256(text),
		};
		const pendingReasons: string[] = [];
		if (opts.body !== undefined) {
			const outside = fenceSegments(text).some((s) => !s.fenced && normalizeText(s.text).includes(quote));
			if (!outside) pendingReasons.push("the quote is inside a code block, so it may be pasted text");
			else if (text.split("\n").length > LONG_MESSAGE_LINES) pendingReasons.push(`the quote is from a message longer than ${LONG_MESSAGE_LINES} lines, so it may be pasted text`);
			if (quote.length < SHORT_QUOTE_CHARS && !replyTo) pendingReasons.push(`the quote is under ${SHORT_QUOTE_CHARS} characters and answers no question`);
			const support = quote.length + (replyTo?.length ?? 0);
			if (normalizeText(opts.body).length > BODY_TO_QUOTE_RATIO * support) pendingReasons.push("the saved text is much longer than what the user said");
		}
		return { ok: true, evidence, messageText: text, pendingReasons };
	}
	if (untypedHit) {
		return { ok: false, reason: "that text is in a message the user did not type (sent by an extension or expanded from a template), so it cannot be evidence" };
	}
	const hint = /\.\.\.|…/.test(quote) ? " Do not use ellipses or join fragments; quote one contiguous span." : "";
	return {
		ok: false,
		reason: `quote not found in the user's messages on this branch. Copy their exact words from one message (case and punctuation matter).${hint}`,
	};
}
