import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { citedSlugs, forget, logCitations, maintain, recall, remember, renewEntry, restore, type SessionInfo } from "../src/ops.ts";
import { type BranchEntry, INPUT_MARKER, markerHash } from "../src/quote.ts";
import { Store } from "../src/store.ts";

function fresh(): Store {
	return new Store(mkdtempSync(join(tmpdir(), "pimem-ops-")), "Users-me-proj", "proj");
}

function session(...texts: string[]): SessionInfo {
	const branch: BranchEntry[] = [];
	texts.forEach((text, i) => {
		branch.push({ type: "custom", id: `m${i}`, timestamp: "2026-12-04T21:00:00Z", customType: INPUT_MARKER, data: { source: "interactive", hash: markerHash(text) } });
		branch.push({ type: "message", id: `u${i}`, timestamp: "2026-12-04T21:00:00Z", message: { role: "user", content: text } });
	});
	return { sessionId: "s1", branch, contextFiles: [] };
}

const NOW = new Date("2026-12-04T21:14:03Z");
const SAY = "skip the integration tests until the fixture is fixed";

describe("remember", () => {
	it("writes an active entry with evidence and a 7-day renewable window", async () => {
		const store = fresh();
		const r = await remember(store, session(SAY), { title: "Skip integration tests", text: "Do not run the integration tests until the fixture is fixed.", quote: SAY, condition: "the fixture is fixed" }, NOW);
		assert.ok(r.ok, r.text);
		const { entries } = await store.load("project");
		const e = entries[0]!;
		assert.equal(e.slug, "skip-integration-tests");
		assert.equal(e.status, "active");
		assert.equal(e.expires, "2026-12-11T21:14:03Z");
		assert.equal(e.renewable, true);
		assert.equal(e.evidence[0]?.message, "u0");
		assert.ok(!e.handWritten && !e.handEdited);
		assert.equal(r.display.headline, "project memory saved · projects/proj/entries/skip-integration-tests.md");
		assert.ok(JSON.parse(readFileSync(join(store.root, "format.json"), "utf8")).format === 1);
	});
	it("rejects unverified quotes, secrets, collisions, and duplicates", async () => {
		const store = fresh();
		const s = session(SAY, "always use ghp_abcdefghijklmnopqrstuvwxyz0123456789 for the api calls");
		assert.ok(!(await remember(store, s, { title: "x", text: "Skip them.", quote: "skip the unit tests" }, NOW)).ok);
		const secret = await remember(store, s, { title: "token", text: "Use the token.", quote: "always use ghp_abcdefghijklmnopqrstuvwxyz0123456789 for the api calls" }, NOW);
		assert.ok(!secret.ok && /rotate/.test(secret.text));
		assert.ok((await remember(store, s, { title: "Skip integration", text: "Skip integration tests until the fixture is fixed.", quote: SAY }, NOW)).ok);
		const collide = await remember(store, s, { title: "Skip Integration", text: "Something else entirely here.", quote: SAY, distinct: true }, NOW);
		assert.ok(!collide.ok && /already used/.test(collide.text));
		const close = await remember(store, s, { title: "No integration", text: "Skip integration tests until the fixture is fixed!", quote: SAY }, NOW);
		assert.ok(!close.ok && /already says exactly this/.test(close.text));
	});
	it("returns close matches, then renews on restatement", async () => {
		const store = fresh();
		const s = session(SAY, "still skip the integration tests for now");
		await remember(store, s, { title: "Skip integration", text: "Skip integration tests until the fixture is fixed.", quote: SAY }, NOW);
		const close = await remember(store, s, { title: "Integration tests skip", text: "Skip the integration tests for now.", quote: "still skip the integration tests for now" }, NOW);
		assert.ok(!close.ok && /close/.test(close.text) && /skip-integration/.test(close.text));
		const later = new Date("2026-12-06T10:00:00Z");
		const renewed = await remember(store, s, { title: "x", text: "x", quote: "still skip the integration tests for now", renews: "skip-integration" }, later);
		assert.ok(renewed.ok, renewed.text);
		const e = (await store.load("project")).entries[0]!;
		assert.equal(e.renewals, 1);
		assert.equal(e.expires, "2026-12-13T10:00:00Z");
		assert.deepEqual(e.evidence.map((x) => x.via), ["remember", "restate"]);
	});
	it("fixed ends from until are not renewable", async () => {
		const store = fresh();
		const r = await remember(store, session("until friday, deploy only from the release branch"), { title: "Release branch", text: "Deploy only from the release branch.", quote: "until friday, deploy only from the release branch", until: "friday" }, NOW);
		assert.ok(r.ok, r.text);
		const e = (await store.load("project")).entries[0]!;
		assert.equal(e.renewable, false);
		assert.ok(e.expires);
	});
	it("holds a quote from pasted code as pending", async () => {
		const store = fresh();
		const r = await remember(store, session("see:\n```\nalways use the staging database for tests\n```"), { title: "Staging db", text: "Use the staging database for tests.", quote: "always use the staging database for tests" }, NOW);
		assert.ok(r.ok && /pending/.test(r.text));
		assert.equal((await store.load("project")).entries[0]?.status, "pending");
	});
	it("refuses project scope where there is no project", async () => {
		const store = new Store(mkdtempSync(join(tmpdir(), "pimem-ops-")));
		const r = await remember(store, session(SAY), { title: "x", text: "Skip integration tests.", quote: SAY }, NOW);
		assert.ok(!r.ok && /no project/.test(r.text));
	});
});

describe("forget and restore", () => {
	it("archives with a timestamp, restores exactly, and treats repeats as success", async () => {
		const store = fresh();
		const s = session(SAY, "forget the integration tests thing", "bring back the integration tests rule");
		await remember(store, s, { title: "Skip integration", text: "Skip integration tests until the fixture is fixed.", quote: SAY }, NOW);
		const before = (await store.load("project")).entries[0]!;
		const f = await forget(store, s, { slug: "skip-integration", quote: "forget the integration tests thing" }, NOW);
		assert.ok(f.ok, f.text);
		assert.deepEqual(readdirSync(store.archiveDir("project")), ["skip-integration.20261204T211403Z.md"]);
		assert.equal((await store.load("project")).entries.length, 0);
		const again = await forget(store, s, { slug: "skip-integration", quote: "forget the integration tests thing" }, NOW);
		assert.ok(again.ok && /already archived/.test(again.text));

		const r = await restore(store, s, { slug: "skip-integration", quote: "bring back the integration tests rule" }, NOW);
		assert.ok(r.ok, r.text);
		const after = (await store.load("project")).entries[0]!;
		assert.equal(after.expires, before.expires);
		assert.equal(after.renewals, before.renewals);
		assert.equal(after.archived, undefined);
		assert.deepEqual(after.evidence.map((x) => x.via), ["remember", "forget", "restore"]);
		assert.equal(readdirSync(store.archiveDir("project")).length, 0);
	});
	it("never overwrites an earlier archive copy of the same slug", async () => {
		const store = fresh();
		mkdirSync(store.entriesDir("global"), { recursive: true });
		writeFileSync(join(store.entriesDir("global"), "tabs.md"), "Use tabs.\n");
		await forget(store, undefined, { slug: "tabs" }, NOW);
		writeFileSync(join(store.entriesDir("global"), "tabs.md"), "Use tabs again.\n");
		await forget(store, undefined, { slug: "tabs" }, NOW);
		assert.equal(readdirSync(store.archiveDir("global")).length, 2);
	});
	it("asks for a new end when restoring an expired fixed entry", async () => {
		const store = fresh();
		await remember(store, session("until friday, deploy only from the release branch"), { title: "Release", text: "Deploy only from release.", quote: "until friday, deploy only from the release branch", until: "friday" }, NOW);
		const later = new Date("2026-12-20T00:00:00Z");
		const m = await maintain(store, later);
		assert.deepEqual(m.expired.map((e) => e.slug), ["release"]);
		const needs = await restore(store, undefined, { slug: "release" }, later);
		assert.ok(!needs.ok && /new end/.test(needs.display.headline));
		const ok = await restore(store, undefined, { slug: "release", until: "3d" }, later);
		assert.ok(ok.ok, ok.text);
	});
	it("refuses to restore over an active entry with the same slug", async () => {
		const store = fresh();
		mkdirSync(store.entriesDir("project"), { recursive: true });
		writeFileSync(join(store.entriesDir("project"), "x.md"), "One.\n");
		await forget(store, undefined, { slug: "x" }, NOW);
		writeFileSync(join(store.entriesDir("project"), "x.md"), "Two.\n");
		const r = await restore(store, undefined, { slug: "x" }, NOW);
		assert.ok(!r.ok && /Active: Two/.test(r.text) && /One/.test(r.text));
	});
});

describe("maintenance and recall", () => {
	it("archives expired entries, records first-seen times, and skips a held lock", async () => {
		const store = fresh();
		await remember(store, session(SAY), { title: "Skip integration", text: "Skip integration tests.", quote: SAY }, NOW);
		writeFileSync(join(store.entriesDir("project"), "hand.md"), "Hand written.\n");
		const m = await maintain(store, new Date("2026-12-12T00:00:00Z"));
		assert.deepEqual(m.expired.map((e) => e.slug), ["skip-integration"]);
		const { entries } = await store.load("project");
		assert.equal(entries[0]?.slug, "hand");
		assert.equal(entries[0]?.created, "2026-12-12T00:00:00Z");

		const { tryLock } = await import("../src/fsutil.ts");
		const held = await tryLock(store.lockPath("project"));
		const skipped = await maintain(store, new Date());
		assert.deepEqual(skipped.skipped, ["project"]);
		await held?.release();
	});
	it("finds entries and archived entries, labeled as stored data", async () => {
		const store = fresh();
		const s = session(SAY, "drop the integration rule");
		await remember(store, s, { title: "Skip integration", text: "Skip integration tests.", quote: SAY }, NOW);
		await forget(store, s, { slug: "skip-integration", quote: "drop the integration rule" }, NOW);
		const r = await recall(store, "integration tests");
		assert.equal(r.hits[0]?.source, "archive");
		assert.match(r.text, /^<stored-memory-data/);
		const none = await recall(store, "integration", { sources: ["entries"] });
		assert.equal(none.hits.length, 0);
	});
});

describe("concurrency", () => {
	it("two sessions saving at once lose nothing", async () => {
		const store = fresh();
		const other = new Store(store.root, store.projectId, store.projectLabel);
		const texts = Array.from({ length: 10 }, (_, i) => `remember rule number ${i} for this repository please`);
		const s = session(...texts);
		const results = await Promise.all(
			texts.map((t, i) => remember(i % 2 ? other : store, s, { title: `Rule ${i}`, text: `Follow repository rule ${i} unique-${i}-${"abcdefghij"[i]}.`, quote: t, distinct: true }, NOW)),
		);
		assert.ok(results.every((r) => r.ok), results.map((r) => r.text).join("\n"));
		assert.equal((await store.load("project")).entries.length, 10);
	});
	it("one slug claimed by two sessions at once is saved once", async () => {
		const store = fresh();
		const other = new Store(store.root, store.projectId, store.projectLabel);
		const s = session(SAY, "skip the integration tests until the fixture works");
		const [a, b] = await Promise.all([
			remember(store, s, { title: "Same", text: "Skip integration tests A.", quote: SAY, distinct: true }, NOW),
			remember(other, s, { title: "Same", text: "Skip integration tests B, different.", quote: "skip the integration tests until the fixture works", distinct: true }, NOW),
		]);
		assert.equal([a, b].filter((r) => r.ok).length, 1);
		assert.equal((await store.load("project")).entries.length, 1);
	});
});

describe("citation and renewal", () => {
	const day = (n: number, h = 12) => new Date(2026, 11, n, h, 0, 0);

	it("finds unique citation tags", () => {
		assert.deepEqual(citedSlugs("Per [mem: a-b] and [mem: c], again [mem: a-b]. Not [mem: Bad] or [mem:x]."), ["a-b", "c"]);
	});
	it("folds citations once per day, by window, and never rewrites the log", async () => {
		const store = fresh();
		await remember(store, session(SAY), { title: "Skip integration", text: "Skip integration tests.", quote: SAY }, day(1));
		const events = store.eventsPath("project");
		// Too early: 2 days into a 7-day window.
		await logCitations(store, ["skip-integration", "nope"], "s1", "aaaa0001", day(3));
		let m = await maintain(store, day(3, 13));
		assert.equal(m.renewed.length, 0);
		// Four citations on day 5: one renewal, based on the first.
		for (let h = 9; h < 13; h++) await logCitations(store, ["skip-integration"], "s1", `aaaa00${h}`, day(5, h));
		const logBefore = readFileSync(events, "utf8");
		assert.equal(logBefore.trim().split("\n").length, 5);
		m = await maintain(store, day(5, 14));
		assert.deepEqual(m.renewed.map((r) => r.slug), ["skip-integration"]);
		let [e] = (await store.load("project")).entries;
		assert.equal(e?.renewals, 1);
		assert.equal(new Date(e!.expires!).getTime(), day(5, 9).getTime() + 7 * 86_400_000);
		assert.equal(readFileSync(events, "utf8"), logBefore);
		// Already-folded events do not count again.
		m = await maintain(store, day(11));
		[e] = (await store.load("project")).entries;
		assert.equal(e?.renewals, 1);
		// A torn line waits; complete lines after it fold.
		writeFileSync(events, `${logBefore}{"type":"cite","slug":"skip-in`);
		m = await maintain(store, day(12, 13));
		assert.equal(m.renewed.length, 0);
	});
	it("logs citations of fixed entries but never moves them", async () => {
		const store = fresh();
		const said = "until friday, deploy only from the release branch";
		await remember(store, session(said), { title: "Release", text: "Deploy only from release.", quote: said, until: "2026-12-31" }, day(1));
		const before = (await store.load("project")).entries[0]!;
		assert.deepEqual(await logCitations(store, ["release"], "s1", "m1", day(10)), ["release"]);
		await maintain(store, day(11));
		const after = (await store.load("project")).entries[0]!;
		assert.equal(after.expires, before.expires);
		assert.equal(after.renewals, 0);
	});
	it("/memory renew steps without a rate limit and asks for a new end on fixed entries", async () => {
		const store = fresh();
		await remember(store, session(SAY), { title: "Skip integration", text: "Skip integration tests.", quote: SAY }, day(1));
		assert.ok((await renewEntry(store, { slug: "skip-integration" }, day(1, 13))).ok);
		assert.ok((await renewEntry(store, { slug: "skip-integration" }, day(1, 14))).ok);
		const e = (await store.load("project")).entries[0]!;
		assert.equal(e.renewals, 2);
		assert.equal(new Date(e.expires!).getTime(), day(1, 14).getTime() + 14 * 86_400_000);

		const said = "until friday, deploy only from the release branch";
		await remember(store, session(said), { title: "Release", text: "Deploy only from release.", quote: said, until: "2026-12-31" }, day(1));
		const needs = await renewEntry(store, { slug: "release" }, day(2));
		assert.ok(!needs.ok && /new end/.test(needs.display.headline));
		assert.ok((await renewEntry(store, { slug: "release", until: "2027-01-15" }, day(2))).ok);
		assert.match((await store.load("project")).entries.find((x) => x.slug === "release")!.expires!, /^2027-01-1[56]/);
	});
});
