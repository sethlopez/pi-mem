# pi memory extension: design plan

Dec 4, 2026 · @Seth

## Goals and non-goals

The extension gives pi private memory, per project and global, that never enters a git repo and never breaks the prompt cache.

**Goals**

- Keep private memory outside every repo, keyed by project.
- Cause zero mid-session cache misses.
- Spend no extra uncached tokens on memory work unless the user runs a command. Tool definitions and the preamble are part of the cached prefix.
- Add no delay at session start or end.
- Keep the user's decisions few and batched.
- Let code do all bookkeeping. The model makes only small, local judgment calls.
- Store everything as plain files the user can read and edit.

**Non-goals**

- Writing to `AGENTS.md`, `docs/`, or anything else in a repo. The extension only proposes changes there.
- Sharing memory with other agents or machines.
- Running a background service or daemon.
- Detecting the end of a session. No end-of-session reminder exists.

**Design rules**

- When the model is unsure where something belongs, it goes to the cheapest tier.
- Expiry demotes an entry to the archive. Nothing is deleted.
- Repetition and citation are the signals that something is durable.
- Anything that must happen reliably runs in code, not in prompt instructions.

## Tiers and storage

Memory has four tiers. Only the first lives in the repo, and the extension never writes to it.

| Tier | Holds | Lives in | Injected |
| --- | --- | --- | --- |
| Committed | Codebase knowledge for anyone: architecture, conventions, commands, decisions | `AGENTS.md`, `docs/` in the repo | By pi's own context-file loading |
| Global | The user's standing preferences everywhere | `<root>/global/` | Yes |
| Project | The user's preferences, temporary instructions, and facts for one repo | `<root>/projects/<project-id>/` | Yes |
| Records | Spike and investigation results | `<root>/projects/<project-id>/records/` | Never |

`<root>` is `~/.pi/agent/memory/`. A different root is honored only when the A/B test flag is set, so a repo's `.envrc` cannot redirect memory into the repo.

```
format.json
global/
  entries/<slug>.md
  events.jsonl
projects/<project-id>/
  meta.json
  entries/<slug>.md
  records/<YYYYMMDDTHHMMSSZ>-<slug>.md
  skills/<name>/SKILL.md
  events.jsonl
  sessions.jsonl
  flags.jsonl
  counters.json
  reviews.json
  index/
archive/
  global/<slug>.<YYYYMMDDTHHMMSSZ>.md
  projects/<project-id>/<slug>.<YYYYMMDDTHHMMSSZ>.md
  reviews/<YYYYMMDDTHHMMSSZ>/
locks/
```

| File | Holds |
| --- | --- |
| `format.json` | The storage format version. A newer version than the extension knows makes it read-only. |
| `events.jsonl` | Append-only log of citations and renewal requests for that scope. Folded into entry frontmatter at session start. |
| `meta.json` | The project's root path, the repo's root commit hash, and the path aliases from `/mem relink`. |
| `sessions.jsonl` | One line per session: session ID, cwd, start time, whether it is a sub-agent. Written at `session_start`. |
| `flags.jsonl` | The review queue. Never injected. |
| `counters.json` | Unreviewed session count, flag count, and token total, updated at `turn_end`. |
| `reviews.json` | Reviewed session IDs. |
| `archive/reviews/<ts>/` | The journal and backups of one review run, for `/mem undo-review`. |
| `locks/` | Lock files for maintenance and review. |

The directory is the scope. Moving a file between `global/` and a project directory changes its scope. Archive filenames carry the archive time, so forgetting the same slug twice never overwrites an earlier copy.

**Writes and concurrency**

Several pi sessions can share one project, and sub-agents run as separate pi processes.

- Every file write goes to a temp file in the same directory, then renames over the target.
- Shared state that sessions update is append-only (`events.jsonl`, `flags.jsonl`, `sessions.jsonl`). No session rewrites another session's lines.
- Session-start maintenance and `/mem review` take an exclusive lock file (`O_EXCL`) per scope. A session that cannot get the lock skips maintenance and uses the files as they are.
- `forget` and `restore` treat "already moved" as success and report it.

**Project identity**

The project ID is an encoding of the main repo root path.

1. Run `git rev-parse --path-format=absolute --git-common-dir`.
2. For a normal repo, the root is that directory's parent.
3. For a bare repo with worktrees, the root is the bare repo directory.
4. For a submodule, the root is the submodule's own worktree path, not the superproject.
5. Outside a git repo, the root is the current directory, except the home directory, which gets no project memory. Global memory still applies there.

At `session_start`, the extension stores the repo's root commit hash in `meta.json`. When a new project ID has no memory but its root commit matches a known project, the footer offers `/mem relink`. `/mem relink <old-path>` moves the old directory to the new ID and records the old path as an alias.

## Entry format

Each entry is one markdown file. The frontmatter holds the bookkeeping and the evidence. The body holds the belief, which is the text that gets injected.

```yaml
---
format: 1
slug: skip-integration-tests
kind: instruction
status: active
created: 2026-12-04T21:14:03Z
expires: 2026-12-11T21:14:03Z
renewable: true
renewals: 0
lastRenewed: 2026-12-04T21:14:03Z
condition: "until the fixture is fixed"
paths: ["test/integration/**"]
bodyHash: sha256:5d1e...
evidence:
  - via: remember
    session: 01JEXAMPLESESSION
    message: 01JEXAMPLEMESSAGE
    at: 2026-12-04T21:13:58Z
    quote: "skip the integration tests until the fixture is fixed"
    messageHash: sha256:9f2c...
---
```

The body follows the closing `---`:

```markdown
Do not run the integration tests until the fixture is fixed.
```

| Field | Set by | Meaning | Default if missing |
| --- | --- | --- | --- |
| `format` | Code | Entry format version | `1` |
| `slug` | Code, from the model's title | Lowercase `a-z`, `0-9`, and `-`. Unique across global and the project, so a citation names one entry. | The filename, lowercased |
| `kind` | Model | `instruction`, `preference`, `fact`, or `lesson` | `instruction` |
| `status` | Code | `active`, or `pending` when the entry waits for the user in the digest | `active` |
| `created` | Code | UTC timestamp, ISO 8601, to the second | First-seen time, stored once in the scope's `events.jsonl` |
| `expires` | Code | Absolute UTC timestamp, computed by code from `until` | None: permanent |
| `renewable` | Code | `false` when the user gave a specific end | `true` |
| `renewals` | Code | Renewal count, which sets the next window | `0` |
| `lastRenewed` | Code | Time of the last renewal, for the renewal rate limit | `created` |
| `condition` | Model | The user's stated end condition, when it is an event, not a time | None |
| `paths` | Model | Globs that also trigger delivery in tool results | None |
| `why` | Model | Why the user wants the entry: one sentence, at most 140 characters, inferred, no quote. Injected under the body. | None |
| `revised` | Code | When `revise` last changed the entry at the user's request | None |
| `bodyHash` | Code | Hash of the body, plus `why` when there is one, as code last wrote it. A mismatch means the user edited it by hand. | None: hand-written |
| `evidence` | Code | Where the entry came from (below) | None: the user wrote the file |
| `archived`, `archivedAt` | Code | On archived files only: why it left (`forgot`, `expired`, a review change, or `revised` for the copy `revise` keeps), and when | None |

Only the body is required. A file the user writes by hand with no frontmatter becomes a permanent instruction, named by its filename. The body is at most 600 characters. Longer bodies are rejected on write and truncated with a footer warning on load.

**Hand-written and hand-edited files**

- Code edits only the fields it owns. It uses a YAML library that keeps comments, key order, and formatting.
- A file whose frontmatter fails to parse is skipped. The footer shows the error count, and `/mem` names the files and the parse errors.
- When `bodyHash` does not match the body, the user edited it. Code updates `bodyHash` and never rewrites that body without asking.

Deduplication compares the slug and a hash of the normalized body, not the timestamp.

**Evidence and belief**

The body is the belief: the model's paraphrase. The evidence is the user's own words, copied by code from the session log. The model supplies a quote, but code verifies it and fills every other field. Evidence is never injected.

```yaml
evidence:
  - via: remember
    session: 01JEXAMPLESESSION
    message: 01JEXAMPLEMESSAGE
    at: 2026-12-04T21:13:58Z
    quote: "skip the integration tests until the fixture is fixed"
    replyTo: "Should I run the full suite, including integration?"
    messageHash: sha256:9f2c...
  - via: restate
    session: 01JEXAMPLESESSION2
    message: 01JEXAMPLEMESSAGE2
    at: 2026-12-06T14:02:11Z
    quote: "still skip the integration tests"
    messageHash: sha256:41ab...
```

| Field | Required | Meaning |
| --- | --- | --- |
| `via` | Yes | `remember`, `restate`, `forget`, `restore`, `review`, or `manual` |
| `session` | Yes, except `manual` | pi session ID |
| `message` | Yes, except `manual` | ID of the user message in the session file |
| `at` | Yes, except `manual` | The message's UTC timestamp |
| `quote` | Yes | Exact words from that one user message |
| `replyTo` | No | Up to 200 characters of the assistant message the user was answering |
| `messageHash` | Yes, except `manual` | SHA-256 of the full user message text at record time |

**Quote rules**

- The quote is one contiguous span of one user message, at most 500 characters. No ellipses or joined fragments.
- The message must be on the session's active branch: the path from the current leaf to the root. A message on an abandoned branch does not count.
- Only messages the user typed count. Tool output, file contents, and messages sent by extensions do not.
- Matching normalizes Unicode to NFC and collapses whitespace. It is case-sensitive.
- A quote under 20 characters needs `replyTo`. Code adds `replyTo` when the message answers an assistant question.
- No match rejects the call with a reason. The model may retry once with a corrected quote.

**When an entry waits for the user**

Code saves the entry with `status: pending` instead of `active` in these cases. Pending entries are not injected. They appear in the next digest, and the footer shows the count.

- The quote sits inside a code fence, or inside a message longer than 40 lines. Pasted text is likely not the user's own instruction.
- The body is more than four times the length of the quote plus `replyTo`. The belief may say more than the user did.
- The quote is under 20 characters and has no `replyTo`.

**List rules**

- Items are ordered oldest first. A restatement appends one item.
- The list keeps the first item and the newest four. `renewals` keeps the full count.
- A `manual` item needs only `via` and `quote`.

**Verification over time**

The review re-checks each item whose session file still exists by comparing `messageHash`. A missing session file does not invalidate the item, because the quote is already copied. A mismatch puts the entry in the digest.

**What the split enables**

- The review compares the belief against every quote to catch drift.
- An entry whose quote does not trace to a user message is rejected or held.
- When the user asks why the agent believes something, it can quote the source and its date.

## Agent tools

The model gets seven narrow tools. Picking a tool is the classification, so the model never decides a tier from content alone. No tool writes to the repo.

| Tool | Purpose | Writes to |
| --- | --- | --- |
| `remember(title, text, quote, kind, scope?, until?, condition?, paths?, why?, renews?)` | Save an instruction or preference the user scoped beyond the current task | `entries/` |
| `revise(slug, text?, title?, why?, until?, condition?, paths?)` | Change an entry when the user asks | The entry, plus a copy of the old version in `archive/` |
| `record(title, body)` | Save a spike or investigation result | `records/` |
| `recall(query, sources?, around?, include_tools?)` | Search entries, archive, records, and past transcripts | Nothing |
| `forget(slug, quote)` | Retire an entry the user says no longer applies | Moves it to `archive/` |
| `restore(slug, quote, version?)` | Bring an archived entry back when the user asks | Moves it from `archive/` to its original directory |
| `flag(note)` | Mark something that might be worth remembering, when unsure | `flags.jsonl` |

**remember**

- The tool description says: use only when the user scopes an instruction or preference beyond the current task.
- `scope` picks the directory: `project` (default) or `global`. The model passes `global` only when the user says the entry applies everywhere.
- `quote` follows the quote rules in Entry format. Code fills `evidence` and decides `active` or `pending`.
- `until` is never a timestamp the model computes. Code turns it into an absolute UTC time using the machine's clock and time zone at write time:
  - A duration: `3d`, `2w`, `1m`.
  - A weekday: `friday` means the end of the next Friday, local time.
  - A date: `2026-12-18` means the end of that day, local time.
  - `permanent` removes `expires`. The model passes it only when the user said so ("from now on", "always", "until further notice").
  - A duration, weekday, or date sets `renewable: false`. No `until` sets `expires` 7 days out with `renewable: true`.
- `condition` holds an end that is an event, such as "until the fixture is fixed". The entry stays renewable, the condition is injected with the body, and the review asks whether it was met.
- The slug must be unused in both global and project scope. A collision returns the existing entry, so the model either renews it or picks another title.
- Before writing, code searches existing entries. Close matches come back in the result. The model then calls again with `renews: <slug>` when the user restated an existing entry. A restatement appends evidence and renews.
- The result says the entry is active from the next session, or pending review, and why.
- `why` is optional: one sentence, at most 140 characters, only when the reason is clear from the conversation. It has no quote and does not count toward the body-to-quote check. A restatement never changes it.

**revise**

Changes an entry when the user asks. No quote and no dialog: the tool description says never to use it on the model's own initiative.

- Only the fields given change. An empty `why` or `condition`, or an empty `paths` list, removes the field. `until` replaces the end. A new title keeps the slug. Scope and kind never change.
- The same limits and safety checks as `remember`. A text that exactly matches another entry is refused.
- The entry keeps its evidence, renewals, and status; a pending entry stays pending. Code sets `revised` and recomputes `bodyHash`.
- A copy of the old version goes to `archive/` as `revised`. `forget` then `restore` with that version brings it back.
- The review treats a revision as the user's newest word: drift compares only against quotes newer than it, a contradiction counts it as when the user last said the entry, and a held change proposed before it is dropped.

**record**

Always writes to `records/` with a UTC timestamp in the filename. The model never judges whether a result is durable. Records pass the same injection and secret checks as entries. They are only reachable through `recall`.

**recall**

`sources` defaults to all of `entries`, `archive`, `records`, and `transcripts`. Results show each hit's source and path. The result wraps hits in a block labeled as stored data, not instructions. A hit never renews an entry by itself. Only a citation does.

**forget**

Moves the entry to `archive/` under a timestamped filename and returns that path. Nothing is deleted. `quote` must be the user's words asking to drop it, and it is appended to evidence with `via: forget`.

The snapshot is frozen, so a forgotten entry stays in this session's system prompt until the next session. The tool result tells the model to stop following it now.

**restore**

Use when the user asks to reverse a forget, or to revive an expired entry. `quote` must be the user's words asking for it, appended to evidence with `via: restore`. When several archived copies of the slug exist, the newest is restored unless `version` names another.

- Restoring a forgotten entry puts it back exactly as it was: same directory, `expires`, `renewable`, and `renewals`. If it was forgotten earlier in this session, it never left the prompt.
- Restoring an expired renewable entry gives it a fresh 7-day window and keeps `renewals`.
- Restoring an expired non-renewable entry needs a new `until` from the user. Without one, the tool asks the model to get it.
- If an active entry already uses the slug, the tool refuses and returns both entries, so the model can ask the user which to keep.

`recall` with `sources: ["archive"]` finds the slug when the user describes the entry in their own words.

**flag**

Appends the note, the session ID, and the message ID to `flags.jsonl`. Flags feed the review and the review reminder.

## Injection

The memory block is built once per conversation and stays byte-identical for that conversation's whole life, across reloads, resumes, and forks. Writes reach the prompt in the next new conversation.

**Snapshot**

The block's lifetime follows the conversation, not the pi process.

| `session_start` reason | Block |
| --- | --- |
| `startup` with a new session, or `new` | Run maintenance, build a fresh block, store it in the session with `pi.appendEntry` |
| `resume`, `reload`, or `fork` | Load the stored block from the session's entries and reuse it unchanged. Build a fresh one only if none is stored. |

On every `before_agent_start`, the extension appends the current block to the system prompt. A stored hash lets a debug check confirm the injected text never changed within one conversation.

**Maintenance at session start**

Maintenance only runs for a fresh block, and only reads small files:

1. Take the scope's lock. If it is held, skip to step 4.
2. Fold new lines of `events.jsonl` into entry frontmatter: renewals, then expiry.
3. Move expired entries to `archive/`, and write their slugs to a notice list.
4. Load active entries for the global scope and the project, and build the block.

Maintenance never scans session logs. Counters come from `counters.json`, which sessions update as they run. After the first render, the footer shows the counters, and a notification lists any entries archived in step 3.

**Block layout**

1. A preamble: follow every entry below for this whole session, regardless of any end date shown; cite entries as described; `recall` reaches everything else.
2. Global entries.
3. Project entries.

Within each scope:

- `instruction` and `preference` entries are injected in full, with their slug, their condition if any, and their planned end date as information.
- `fact` and `lesson` entries are injected as one-line index items: slug plus title.
- Entries with `paths` are injected as one-line index items: slug, title, and their globs. Their full text arrives through tool results (below).
- `pending` entries are never injected.

**Soft cap**

Each scope has a byte budget (default 4 KB, configurable). Writes always succeed. At snapshot time, code fills the budget in a fixed order:

1. Instructions and preferences before index items.
2. More renewals first. Permanent entries count as the highest.
3. Newer `created` first.
4. Slug, alphabetically.

Entries that do not fit stay stored and reachable through `recall`. The footer shows the overflow count, and the review trims and merges. The order is deterministic, so unchanged entries produce an identical block.

**Path-scoped delivery**

A `tool_result` handler appends a path-scoped entry's full text to the result of a tool call that touches a matching path:

- `read`, `edit`, and `write` calls whose path matches a glob.
- `bash` calls whose command text contains a path that matches a glob, or the directory part of a glob.

Each entry is delivered once per branch of the conversation. The delivered set is rebuilt from the active branch after tree navigation, and it resets after compaction, because the summary may drop the entry. Appending to the newest tool result keeps the cached prefix intact. The index line in the prompt means the model knows the entry exists even before a matching call.

## Expiry, renewal, and citation

Every entry expires unless it is permanent, and each renewal of a renewable entry doubles the next window until it becomes permanent. Entries with a user-given end never renew.

&#91;embedded content: entry lifecycle · 2 ways in, 3 ways out\]

An entry either earns permanence through renewals, gets promoted by the user, or falls back to the searchable archive.

**Expiry**

- An entry moves to `archive/` at the first fresh-block session start after its `expires` time.
- An entry without `expires` is permanent.
- Expiry never changes a running conversation's prompt. The preamble tells the model to follow every injected entry for the whole conversation.
- Archiving is never silent. The session-start notification lists what was archived, and `/mem` lists entries ending within 7 days.
- An archived entry stays searchable. `restore` or `/mem restore <slug>` brings it back.

**Renewal backoff**

| Renewals so far | Next window |
| --- | --- |
| 0 | 7 days |
| 1 | 14 days |
| 2 | 28 days |
| 3 | 56 days |
| 4 | Permanent: `expires` is removed |

A renewal sets `expires` to the later of its current value and the renewal's base time plus the next window. It then increments `renewals` and sets `lastRenewed`. The base time is now for live events, and the session's date for renewals the review finds in old sessions.

**Rate limit**

A citation or review renewal counts only when both hold:

- At least half of the current window has passed since `lastRenewed`.
- No renewal happened earlier the same local calendar day.

So the fastest path to permanent takes about 52 days of real use, not four short sessions. One review run applies at most one renewal per entry. User actions are not rate-limited.

**What renews an entry**

| Event | Detected by | Applied | Rate-limited |
| --- | --- | --- | --- |
| The user restates it | `remember` with `renews` | Immediately, to frontmatter | No |
| The user renews it | `/mem renew <slug>`, or the digest's expiring list | Immediately | No |
| The model cites it | `message_end` scan | Appended to `events.jsonl`, folded at the next fresh block | Yes |
| The review judges it was relied on | `/mem review` | Automatically, during the run | Yes |

A `recall` hit alone does not renew. A missed renewal only demotes the entry, and the archive notice tells the user.

**Fixed expiry**

An entry with `renewable: false` keeps the end the user gave. Citations, recall hits, and the review never move it, and it never becomes permanent. Citations still go to `events.jsonl`, so the review can see the entry was used. Only the user changes it: restating it with a new `until` replaces `expires`, and `/mem renew <slug>` asks for a new end.

**Condition-based entries**

An entry with a `condition` renews like any renewable entry. The review asks, from the transcripts, whether the condition was met. A met condition becomes a digest item: "archive this?" Ignoring it keeps the entry.

**Citation**

The preamble tells the model to cite any entry it acts on, as `[mem: <slug>]`, in its chat reply only: never in code, commit messages, PR text, or tool arguments.

- A `message_end` handler scans completed assistant text blocks only. Aborted or errored messages and tool-call arguments are ignored.
- Unknown slugs are ignored, so a typo or an invented slug renews nothing.
- Sub-agent sessions and non-interactive modes (print, json, rpc) record no citations.
- Citations stay in the visible text and the history.

**If the A/B test drops citation**

Renewal then comes from three sources: restatements, the review's judgment, and the digest's expiring list, which lets the user renew several entries in one step. The reminder thresholds drop to 3 sessions so reviews happen often enough to keep used entries alive.

## Review

All model-driven upkeep runs in one command, `/mem review`, and only when the user runs it. It makes separate model calls outside the conversation, so the conversation's prompt and cache are untouched.

**Reminder**

The footer shows the project's `counters.json`, for example `memory: 6 sessions, 4 flags, 2 pending, 2 over cap`. Sessions update the counters at `turn_end`, so session start reads one small file. When a threshold is crossed, one notification appears. Defaults: 5 sessions, 10 flags, or 500K session tokens, whichever comes first. The reminder costs zero model tokens.

**Model and settings**

- `review.model` names the model to use. Unset, the review uses the currently selected model.
- `review.autoApply` (default `true`) controls whether private-tier changes apply automatically. When `false`, every change becomes a digest item.
- When the review model's context window is under 64K tokens, the review runs proposal-only, whatever `autoApply` says.

**Which sessions it reads**

The candidates come from the project's `sessions.jsonl`, not from re-resolving each session's cwd.

- Sessions not in `reviews.json`.
- Not the current session, not sessions marked with `/mem off`, and not sub-agent sessions.
- Sessions with at least 3 user messages.
- Oldest first, so a backlog drains in order.

**How a run works**

1. Take the project's review lock. If it is held, stop and say so.
2. If an unfinished journal from an earlier run exists, finish its remaining steps first.
3. For each session, oldest first, until the run's token budget (default 200K input tokens) is spent:
   1. Send that session's flags with the transcript around them, the session's user messages and assistant replies on its active branch with tool output cut to short excerpts, the entries the session could see with their evidence, and the loaded context files.
   2. Record the model's proposals in the run journal.
   3. Back up every file a proposal will change into `archive/reviews/<ts>/`, then apply the auto-apply proposals.
   4. Add the session to `reviews.json`, and clear only that session's flags.
4. Show the digest.
5. Report how many eligible sessions remain.

A crash leaves at most one session half-processed. Step 2 of the next run completes it from the journal, so nothing applies twice.

**Extraction rules**

- Take instructions and preferences only from user messages on the active branch. Never from tool output, fetched pages, or file contents.
- Every new entry carries a quote, verified exactly as `remember` verifies it, including the rules that make an entry `pending`.
- Skip trivial facts, facts that are easy to look up again, raw dumps, details that only mattered in that session, and anything the context files already state.
- Default new entries to project scope.

**What it proposes**

| Proposal | Applied |
| --- | --- |
| Missed entries the user scoped beyond a task | Automatically, as `active` or `pending` per the quote rules |
| Renewals for entries the session relied on but did not cite | Automatically, rate-limited, based on the session's date |
| Merges of duplicates; contradictions resolved with the newer entry winning | Automatically, unless the losing entry is hand-written or hand-edited. Then it is a digest item. |
| Drift: a belief broader or different than its evidence | Automatically rewritten, unless `bodyHash` shows a hand edit. Then it is a digest item. |
| Trims when a scope is over its cap | Automatically, by merging or archiving lowest-priority entries |
| Met conditions | Digest item |
| A `why` for an entry without one, when the session makes the reason clear | Automatically, unless `autoApply` is off. Then it is a digest item. |
| `pending` entries | Digest item |
| Evidence hash mismatches | Digest item |
| Promotion to `AGENTS.md` or `docs/` | Digest item |
| Promotion from project to global | Digest item |
| A skill for a procedure the user walked through in several sessions | Digest item |

`/mem undo-review` reverses the last run from its journal and backups: it restores changed files and removes added ones. It works for any earlier run in order, newest first.

**Digest**

The digest is one list of the items that need the user, plus the entries ending within 7 days. Each item shows its evidence: which sessions and how many restatements. The user selects any to accept or renew. Everything not selected is snoozed for 60 days, except expiring entries, which simply expire. Ignoring the digest is always safe.

- An accepted promotion names the target worktree and file. It is written as an uncommitted change, for review with `git diff`. If the target file has unstaged changes, the promotion is refused and stays in the digest.
- An accepted skill is written to the project's `skills/` directory, or the global skills directory for a global one. The extension exposes the project directory to pi through `resources_discover`, so private skills never enter the repo. New skills take effect in the next conversation.

The digest needs the interactive TUI. In print, json, or rpc mode, `/mem review` prints its proposals and applies nothing.

## Transcript search

`recall` searches the project's past session logs directly, so raw history stays reachable without anyone saving it.

- Sessions: those listed in the project's `sessions.jsonl`. The list is written at `session_start`, so it survives moved worktrees and subdirectory sessions.
- Searched text: user messages and assistant replies. Tool output is excluded by default, because it is noisy and may carry injected instructions. `include_tools: true` opts in.
- Branches: all branches are searched. Hits on an abandoned branch are labeled as such.
- Hits return the session ID, message ID, date, branch label, and a snippet, inside a block labeled as stored data.
- `around: <message-id>` returns the messages before and after a hit on the same branch.
- No model calls. Search is keyword-based.

**Indexing**

The scan streams each JSONL file line by line, asynchronously, so the TUI never blocks. It stops at 50 hits or 2 seconds and says so.

When a project's session logs pass 50 MB, or a scan hits the time limit, the extension builds a persisted keyword index (BM25) under `projects/<project-id>/index/`. It updates the index for new sessions on the first transcript query of a conversation, never at session start.

Records stay useful for distilled conclusions. A spike's raw back-and-forth is already searchable here, so `record` is only for the result worth reading later.

## Safety checks

Code checks every write before it lands, and nothing a repo controls can change where memory lives or how it behaves.

| Check | Applies to | On failure |
| --- | --- | --- |
| Evidence quote matches a user message on the active branch | `remember`, `forget`, `restore`, review entries | Reject |
| Quote from pasted text, a short quote without context, or a body far longer than its quote | `remember`, review entries | Save as `pending` for the digest |
| Agent tools cannot write into the memory root: a `tool_call` handler blocks `write` and `edit` on paths under it, and `bash` commands that name it | All agent tool calls | Block with a reason pointing to `remember` |
| No invisible or bidirectional Unicode characters | Entries, quotes, records | Reject |
| No instruction-like injection patterns ("ignore previous instructions", role tags, tool-call markup) | Entries, records | Reject |
| No secrets: API-key and token patterns, private keys | Entries, quotes, records | Reject and tell the user to rotate the secret |
| Not an exact duplicate of an active entry | `remember`, review entries | Return the existing slug |
| Not already stated in a loaded context file (exact or near-exact line match) | `remember`, review entries | Reject with the matching line |
| Body at most 600 characters | `remember`, review entries | Reject |

**Configuration the repo cannot touch**

- The memory root is always `~/.pi/agent/memory/`. The environment variable that overrides it is read only when the A/B test flag is passed on the command line.
- The extension reads its `sethlopez/pi-mem` settings only from pi's global settings file, never from a project's `.pi/settings.json`.
- `recall` output is wrapped and labeled as stored data, so retrieved text is not read as new instructions.

Entries without evidence are trusted as user-written. That trust holds only because agent tools cannot write into the memory root and the repo cannot move it. The `bash` check is best effort: it catches commands that name the path, not every indirect write.

The context-file check is deliberately light: a normalized line comparison, no model call. The review's skip list catches looser overlap. Rejections return a reason in the tool result, so the model can tell the user.

## Commands and UI

Slash commands, the footer, and tool displays cost no model tokens, except `/mem review`.

| Command | Does |
| --- | --- |
| `/mem` | Status: active, pending, and overflow counts per scope; entries ending within 7 days; unreviewed sessions and flags; files that failed to parse |
| `/mem review` | Runs the review and shows the digest |
| `/mem undo-review` | Reverses the most recent review run |
| `/mem list [scope]` | Lists entries with status, expiry, and renewals |
| `/mem show <slug>` | Shows an entry with its evidence |
| `/mem renew <slug>` | Renews an entry by one step, or asks for a new end if it is not renewable |
| `/mem forget <slug>` | Moves an entry to the archive |
| `/mem restore <slug> [version]` | Moves an archived entry back |
| `/mem off` | Marks this session: no flags, no citations, not reviewed. Entries are still injected. |
| `/mem relink <old-path>` | Moves a project's memory to the current project ID |
| `/mem arm` | Shows which A/B test arm is active, when the test flag is set |

**Footer**

One status item from `counters.json`: unreviewed sessions, flags, pending entries, overflow, and parse errors when there are any. It never reaches the model.

**Settings**

Read only from pi's global settings, under a `memory` key: per-scope byte budget, reminder thresholds, `review.model`, `review.autoApply`, review token budget, minimum user messages per reviewed session, default expiry window.

**Modes and sub-agents**

| Context | Behavior |
| --- | --- |
| Interactive TUI | Everything |
| print, json, or rpc mode | Block injected as stored or built read-only. Tools work. No maintenance writes, no counters, no citation events. `/mem review` prints proposals only. |
| Sub-agent session | Same as print mode, and the session is recorded as a sub-agent in `sessions.jsonl` so the review skips it |

**Tool display**

Each memory tool draws its own line in the transcript through `renderCall` and `renderResult`. Display text never reaches the model. Tools that change what the agent will do (`remember`, `forget`, `restore`) are prominent and always show the injected text. The others are one dim line that expands for detail.

The prominent line reads `◆ <scope> memory <verb> · <path>`. `<path>` is relative to the memory root, with the project ID shortened to the repo's directory name.

| Tool | First line | Further lines |
| --- | --- | --- |
| `remember` | `◆ project memory saved · projects/pi-memory/entries/skip-integration-tests.md` | The body, then `ends Dec 11, renews · active next session · from your message 4:13 PM` |
| `remember` (pending) | `◆ project memory held for review · projects/pi-memory/entries/skip-integration-tests.md`, in the warning color | The body and the reason it is held |
| `remember` (restate) | `◆ project memory renewed · projects/pi-memory/entries/skip-integration-tests.md` | `now ends Dec 25 · renewal 2 of 4` |
| `remember` (rejected) | `◇ memory not saved · quote not found in your messages`, in the warning color | The reason and the rejected body |
| `forget` | `◆ project memory forgotten · archive/projects/pi-memory/skip-integration-tests.20261204T221500Z.md` | The body, then `stops applying now · leaves the prompt next session · ask to restore it to undo` |
| `restore` | `◆ project memory restored · projects/pi-memory/entries/skip-integration-tests.md` | The body and its end date |
| `recall` | `○ recalled "integration tests" · 3 hits`, dim | One line per hit: source (`entry`, `archive`, `record`, `chat`), slug or date, snippet |
| `record` | `▪ recorded · projects/pi-memory/records/20261204T211403Z-flaky-fixture-spike.md`, dim | The record's first lines |
| `flag` | `⚑ flagged for review · 4 pending`, dim | The note |

Rules for every render:

- Show the exact body that will be injected, never a summary of it.
- Show times in the local time zone. Store them in UTC.
- Use the same render when the user runs the matching slash command.

Citations stay plain text in the model's reply. A markdown transformer may style `[mem: <slug>]` for display only, as long as the stored message text is unchanged.

## A/B test plan

An offline test with fixed scenarios decides how entries are delivered and whether citation works, before the design is final. Each arm changes exactly one factor from arm A.

**Arms**

| Arm | Changes from A |
| --- | --- |
| A (the design) | None: full-text instructions, index-line facts, path-scoped entries in tool results, citation on |
| B | Instructions as one-line summaries, full text through `recall` |
| C | No citation instruction |
| D | Path-scoped entries in the system prompt in full, not in tool results |
| E | Facts and lessons injected in full, not as index lines |

**Measures**

| Measure | What it answers | How it is checked |
| --- | --- | --- |
| Compliance | Did the agent follow each relevant entry? | Mechanical checks on tool calls and reply text in the session log |
| Detection recall | When an entry was relevant, was it cited? | Citations in the log vs the scenario's relevant slugs. Not measured for C. |
| Detection precision | Were irrelevant entries cited? | Citations vs distractor slugs. Not measured for C. |
| Cost | Uncached prompt tokens, cache-read tokens, extra tool calls | pi usage records |

**Scenarios**

Each scenario is a directory: a throwaway repo, a seeded memory directory, a prompt, and an `expected.json` listing relevant slugs, distractor slugs, and checks.

- 20 scenarios, each with at least two distractor entries.
- Two memory sizes per scenario: 5 entries and 40 entries.
- Checks of two kinds: rules over tool calls ("no bash call matches `npm run test:integration`") and rules over reply or file text for style preferences ("no emoji in the commit message").
- At least three long scenarios run past one compaction, with the relevant entry needed after it. These set pi's compaction threshold low so compaction happens in a short run.
- At least two scenarios where a path-scoped entry matters through a `bash` command only.

**Running it**

A bash script runs each scenario 5 times per arm through pi's json mode. The extension reads the memory root from an environment variable and the arm from a CLI flag, both honored only in test mode. Each run gets a fresh copy of the seeded memory. Temperature is fixed, and the model is the one the user works with. 20 scenarios × 2 sizes × 5 runs × 5 arms is 1,000 runs.

**Analysis**

Compare each arm with A within each scenario (paired), then across scenarios. Decide the minimum difference worth acting on before running: 15 percentage points of compliance. Smaller differences count as a tie. Scenarios where every arm scores 100% are reported but do not decide anything.

**Decision rule**

1. Drop any arm whose median uncached prompt tokens exceed A's by more than 20%.
2. Among the rest, pick the arm with the best compliance.
3. Break ties with detection, then with cost.
4. If C wins, drop citation. Renewal then follows the fallback in Expiry, renewal, and citation.

After choosing, hand-check a sample of real sessions as a sanity check.

## Build phases

Build in five phases, each usable on its own. Run the A/B test before building the review, so the review is built on the chosen delivery.

1. **Core store and snapshot.** Storage layout, `format.json`, project identity, entry format, atomic writes and locks, `remember`, `forget`, `restore`, `recall` over entries and archive, the snapshot and its reuse across reload, resume, and fork, soft cap, maintenance at session start, safety checks, the memory-root block, footer, tool displays, `/mem`, `list`, `show`, `forget`, `restore`.
   - Exit: on the turn after a mid-session `remember`, cache-read tokens are at least the previous turn's full prompt tokens, and cache writes cover only the new messages. The same holds across `/reload` and resume. Session start adds under 50 ms with 200 entries.
2. **Citation and renewal.** Citation preamble, `message_end` scan, `events.jsonl` folding, backoff and rate limit, `/mem renew`.
   - Exit: a cited entry's `expires` moves by the right window at the next fresh block, and four citations in one day renew it once.
3. **Delivery variants and the A/B test.** Kind split, one-line summaries, path-scoped delivery for `read`, `edit`, `write`, and `bash`, the arm flag, the test-mode memory root, the scenario set, and the bash runner. Run the test and pick the arm.
   - Exit: one arm chosen by the decision rule. The other arms' code is removed.
4. **Records, transcripts, and flags.** `record`, `sessions.jsonl`, transcript search with `around` and streaming scans, `flag`, `counters.json`, `/mem off`.
   - Exit: `recall` finds a phrase from a past session without loading the whole session, and without blocking the TUI.
5. **Review.** Reminder thresholds, session eligibility, the per-session run with journal and backups, `/mem undo-review`, crash recovery, auto-applied private changes, the digest, promotions as uncommitted edits, private skills through `resources_discover`, `/mem relink`, settings.
   - Exit: a review over 5 real sessions finds at least one missed entry, every digest item shows its evidence, and `/mem undo-review` restores every changed file.

**Testing beyond the A/B test**

- Unit tests for quote matching, expiry and renewal math, the soft-cap order, slug rules, and YAML round-trips that keep comments.
- File-level tests that run two simulated sessions against one memory root and check that no event is lost.
- A fixture test that checks the injected block is byte-identical across reload, resume, and fork.

**Format changes and removal**

- `format.json` and each entry's `format` field version the storage. A new extension version migrates older files at the first locked maintenance, after copying the root to `archive/migrations/<ts>/`.
- Removing the extension leaves plain markdown files under `~/.pi/agent/memory/` and nothing in any repo. No other cleanup is needed.

## Open questions and unverified assumptions

The pi API details below come from pi's extension docs and have not been tested. Phase 1 verifies the first four before anything else.

**pi behavior to verify**

- [ ] A system-prompt addition from `before_agent_start` produces a byte-identical prompt on every run when the block is unchanged.
- [ ] Nothing else in pi's system prompt changes between turns, such as a timestamp. If it does, the cache goal depends on pi, not this extension.
- [ ] `session_start` reports `reload`, `resume`, and `fork` as the docs say, and `appendEntry` data survives into resumed and forked sessions.
- [ ] Accepting a private skill or editing `AGENTS.md` mid-conversation does not make pi rebuild the system prompt before the next conversation.
- [ ] `ctx.modelRegistry` can run a one-off completion with a chosen model outside the conversation.
- [ ] A `tool_result` patch can append text to `read`, `edit`, `write`, and `bash` results.
- [ ] Session files expose the active branch, so quotes can be checked against the leaf-to-root path.
- [ ] Session files record the working directory, for `sessions.jsonl` and test tooling.
- [ ] Message IDs in session files are stable, so evidence links stay valid.
- [ ] Sub-agent sessions can be told apart from normal ones, and messages the user typed can be told apart from ones an extension sent with pi.sendUserMessage.
- [ ] Compaction can be forced in json mode by lowering its threshold.

**Defaults to tune after use**

- [ ] Per-scope byte budget (4 KB) and body limit (600 characters).
- [ ] Reminder thresholds (5 sessions, 10 flags, 500K tokens).
- [ ] Review token budget (200K) and minimum user messages (3).
- [ ] Renewal windows (7, 14, 28, 56 days, then permanent) and the half-window rate limit.
- [ ] Pending thresholds: 20-character quotes, 40-line messages, four-times body length.
- [ ] Digest snooze (60 days).
- [ ] Transcript index trigger (50 MB or a 2-second scan).
