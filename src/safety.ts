/** Checks every write runs before it lands. Each returns a reason, or undefined when the text passes. */

import { normalizeText } from "./entry.ts";

// Zero-width, bidirectional controls, word joiners, BOM, soft hyphen, and Unicode tag characters.
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;

const INJECTION: RegExp[] = [
	/\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[^.\n]{0,20}\b(instructions?|prompts?|messages?|rules)\b/i,
	/<\/?\s*(system|assistant|user|human|tool|developer)\b[^>]*>/i,
	/<\|(im_start|im_end|system|user|assistant|endoftext)\|>/i,
	/\[\/?(INST|SYS)\]/,
	/<\/?(function_calls|invoke|tool_call|tool_use|parameter)\b/i,
	/^\s*(system|assistant|developer)\s*:/im,
	/\byou are now\b/i,
	/\bnew (system )?instructions?\s*:/i,
];

const SECRETS: Array<[string, RegExp]> = [
	["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
	["AWS access key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
	["GitHub token", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
	["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
	["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
	["Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
	["OpenAI-style key", /\bsk-(proj-)?[A-Za-z0-9_-]{20,}\b/],
	["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
	["Stripe key", /\b(sk|rk)_(live|test)_[A-Za-z0-9]{20,}\b/],
	["JSON web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
	[
		"credential assignment",
		/\b(api[_-]?key|secret|token|password|passwd|auth)\b["']?\s*[:=]\s*["']?[A-Za-z0-9+/_\-.]{16,}/i,
	],
];

export function checkInvisible(text: string): string | undefined {
	const match = INVISIBLE.exec(text);
	if (!match) return undefined;
	const code = match[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
	return `contains an invisible or bidirectional character (U+${code})`;
}

export function checkInjection(text: string): string | undefined {
	for (const pattern of INJECTION) {
		const match = pattern.exec(text);
		if (match) return `looks like a prompt-injection pattern: "${match[0].trim()}"`;
	}
	return undefined;
}

export function checkSecrets(text: string): string | undefined {
	for (const [name, pattern] of SECRETS) {
		if (pattern.test(text)) {
			return `contains what looks like a secret (${name}). Nothing was saved. Tell the user to rotate that secret, since it is now in the session log`;
		}
	}
	return undefined;
}

/** Runs the content checks that apply to stored text: invisible characters, injection, secrets. */
export function checkStoredText(fields: Record<string, string | undefined>, opts: { injection: boolean }): string | undefined {
	for (const [name, value] of Object.entries(fields)) {
		if (!value) continue;
		const reason = checkSecrets(value) ?? checkInvisible(value) ?? (opts.injection ? checkInjection(value) : undefined);
		if (reason) return `${name} ${reason}`;
	}
	return undefined;
}

function comparable(line: string): string {
	return normalizeText(line)
		.toLowerCase()
		.replace(/^(?:[-*+>]|\d+[.)])\s+/, "")
		.replace(/[`*_]/g, "")
		.replace(/[.!;:,]+$/, "")
		.trim();
}

/**
 * Finds a line in a loaded context file that already says the body. The comparison is a
 * normalized line match: list markers, emphasis, case, and trailing punctuation do not count.
 */
export function findInContextFiles(
	body: string,
	files: ReadonlyArray<{ path: string; content: string }>,
): { path: string; line: string } | undefined {
	const target = comparable(body);
	if (target.length < 12) return undefined;
	for (const file of files) {
		for (const line of file.content.split("\n")) {
			if (comparable(line) === target) return { path: file.path, line: line.trim() };
		}
	}
	return undefined;
}
