/**
 * Scores one pilot run: which path-scoped entries arrived in tool results, and how often.
 *
 *   node pilot/score.ts <run.jsonl> <expected.json>
 *
 * Exits 1 when delivery did not behave as expected. Compliance is not scored.
 */

import { readFileSync } from "node:fs";

interface Expected {
	delivered: string[];
	notDelivered: string[];
	maxPerSlug: number;
}

interface Event {
	type: string;
	message?: { role: string; toolName?: string; stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> };
	entry?: { type: string; customType?: string; data?: { slugs?: string[] } };
}

const [logPath, expectedPath] = process.argv.slice(2);
if (!logPath || !expectedPath) {
	console.error("usage: node pilot/score.ts <run.jsonl> <expected.json>");
	process.exit(2);
}
const expected = JSON.parse(readFileSync(expectedPath, "utf8")) as Expected;
const events = readFileSync(logPath, "utf8")
	.split("\n")
	.filter((l) => l.trim())
	.flatMap((l) => {
		try {
			return [JSON.parse(l) as Event];
		} catch {
			return [];
		}
	});

const inResults = new Map<string, number>();
const tools: string[] = [];
for (const e of events) {
	if (e.type !== "message_end" || e.message?.role !== "toolResult") continue;
	tools.push(e.message.toolName ?? "?");
	const text = (e.message.content ?? []).map((c) => c.text ?? "").join("\n");
	if (!text.includes("[private memory]")) continue;
	for (const m of text.matchAll(/^- \[([a-z0-9-]+)\]/gm)) inResults.set(m[1]!, (inResults.get(m[1]!) ?? 0) + 1);
}
const marked = new Map<string, number>();
for (const e of events) {
	if (e.type !== "entry_appended" || e.entry?.customType !== "pi-mem/delivered") continue;
	for (const s of e.entry.data?.slugs ?? []) marked.set(s, (marked.get(s) ?? 0) + 1);
}

const problems: string[] = [];
if (events.length === 0) problems.push("empty log: pi did not run");
const lastReply = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").at(-1)?.message;
if (lastReply?.stopReason === "error") problems.push(`model error: ${lastReply.errorMessage ?? "unknown"}`);
for (const slug of expected.delivered) if (!inResults.has(slug)) problems.push(`${slug}: expected in a tool result, not found`);
for (const slug of expected.notDelivered) if (inResults.has(slug)) problems.push(`${slug}: delivered but should not be`);
for (const [slug, n] of inResults) if (n > expected.maxPerSlug) problems.push(`${slug}: delivered ${n} times`);
for (const [slug, n] of inResults) if (marked.get(slug) !== n) problems.push(`${slug}: ${n} in results but ${marked.get(slug) ?? 0} delivery markers`);

console.log(`   tools: ${tools.join(", ") || "(none)"}`);
console.log(`   delivered: ${[...inResults].map(([s, n]) => `${s}×${n}`).join(", ") || "(none)"}`);
if (problems.length > 0) {
	for (const p of problems) console.log(`   FAIL ${p}`);
	process.exit(1);
}
console.log("   ok");
