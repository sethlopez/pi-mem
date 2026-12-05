# Handoff: pi-mem

Status as of 2026-12-05. Phases 1 to 4 are built and committed. Phase 5 is split into 5a to 5d;
5a and 5b are built and committed (`c94e80b`) and pass their tests, but neither has been run in a
real TUI session or against a real model. The user tests them in normal use over time (decision
10). **Next: 5c** (see "Remaining phases"). This file covers the state of the work, what was learned about pi, the
decisions made with the user, and the remaining phases.

- Design: `docs/design-plan.md`, a copy of the user's plan. It is the source of truth except
  where this file records a decision.
- Usage: `README.md`.
- Verify: `npm run check`, which runs typecheck and every test. 99 tests. The "under 50 ms with
  200 entries" test is timing-sensitive and fails when the machine is heavily loaded (seen at
  load average ~200, also without phase 2 code). Rerun it alone before suspecting a regression.

## Rules for whoever continues

- Pi is 1.8.0. The dev dependencies pin `@earendil-works/*` to 1.8.0. When pi updates, bump
  those dependencies and rerun `npm run check` before trusting anything below.
- The package loads through `"~/projects/pi-mem"` in `packages` in
  `~/dotfiles/pi/dot-pi/agent/settings.json`. That file is a symlink into the dotfiles repo.
  Edit and commit it there, and follow `~/dotfiles/AGENTS.md`.
- Memory lives in `~/.pi/agent/memory/`. Never write there in tests. Tests pass a temp `root`
  to `createMemoryExtension()`. The `tool_call` guard also blocks the agent's own bash commands
  whose text names that path, even read-only copies and scripts that only mention it, so a
  check against real memory is the user's to run. Edit docs that mention the path with the
  edit tool, not a bash script.
- Commits are signed through 1Password. A commit can fail with "1Password: failed to fill whole
  buffer"; retrying later worked. Do not turn signing off.
- Every phase ends with its exit check from the design plan, run as an automated test where
  possible.

## Decisions made with the user

1. **No 1,000-run A/B test.** The user cannot afford it. Phase 3 becomes:
   - Ship arm A, the design as written. Do not build switching code for arms B through E.
   - Run a pilot of about 5 scenarios on the user's local omlx model (`omlx/Qwen3.8-27B-oQ4e-mtp`
     in settings). It checks only that delivery works mechanically, for example that
     path-scoped entries arrive in tool results. Do not read compliance numbers from it.
   - Watch citations in real use. If they prove unreliable, switch to the plan's fallback:
     renewal from restatements, the review, and the digest's expiring list, with reminder
     thresholds lowered to 3 sessions.
   - Optional later: arms A and C only, on Haiku, at 10 scenarios × 3 runs.
2. **Headless sessions cannot write.** In print and json mode, `remember`, `forget`,
   `restore`, `record`, and `flag` refuse, and `recall` still works. Their one write is their
   `sessions.jsonl` line (phase 4). Sub-agents run headless:
   `@tintinweb/pi-subagents` binds extensions with no mode, which is `print`. Their task prompt
   arrives as an `interactive` input the parent model wrote, so the quote check alone would
   accept it. RPC mode can still write.
3. **Close matches take two calls.** When an entry is similar (word-set similarity of 0.5 or
   more), `remember` saves nothing and lists the matches. The model calls again with
   `renews: <slug>` or `distinct: true`.
4. **Format additions:** a `title` field (needed for index lines), `pendingReason`, and an `h`
   unit for `until`.
5. **The source lives in a separate repo** at `~/projects/pi-mem`, not in dotfiles, because it
   needs `node_modules`.
6. **The model's `forget` needs a confirm.** The quote check proves the user typed the words, not
   that they meant to drop the entry. See "Phase 3 as built". `remember` and `restore` do not
   ask: they add or bring back, and their results show in the transcript.
7. **`record` has no confirm** (decided 2026-12-05). It adds, like `remember`. Headless sessions
   still refuse it.
8. **Transcript search backfills.** It covers sessions in `sessions.jsonl` plus older files in
   pi's session directories whose header cwd lies inside the project, so history from before
   phase 4 is searchable.
9. **No BM25 index yet; the scan is ranked instead.** The scan scores every match it reads with
   BM25 and keeps the best, instead of the first 50. Build the persisted index only when the
   2-second limit is hit in real use. Measured 2026-12-05 on the user's largest project group
   (`cad`, 14 files, ~60 MB): 160 to 180 ms without tool output, 280 to 370 ms with it.
10. **5a and 5b are tested in real use, not in a dedicated check** (decided 2026-12-05). The
    user runs `/memory review` when the reminder fires. 5c does not wait for it. When the user
    reports what a review saved, held, or skipped, tune `REVIEW_SYSTEM` in `src/review.ts` from
    that. The user's settings for this, in pi's global settings (a dotfiles symlink):
    `memory.review.autoApply: false` (new entries land as pending, renewals are not applied),
    `memory.review.model: "claude-code/claude-haiku-4-5"`, and `memory.reminder.sessions: 2`.
    The user may switch the model to a local one such as `omlx/Inkling-2-Mini-oQ4e-mtp`.

## Pi facts verified on 1.8.0

These were tested in `test/e2e.test.ts` or in throwaway spikes.

- **Prompt injection:** set `event.systemPromptOptions.sections.memory` in `before_agent_start`.
  Never return `systemPrompt`: that forces a full prompt replacement. An unchanged section is
  sent once and never patched. A changed one is appended as a system message.
- **Session start:** `session_start` reasons are `startup`, `new`, `resume`, `reload`, and
  `fork`. Entries from `pi.appendEntry` made during `session_start` persist, survive resume,
  and are copied into forks. A fork's header has `parentSession`.
- **Typed input:** the `input` event gives `source` as `interactive`, `rpc`, or `extension`. The
  extension records each input as a `pi-mem/input` custom entry with a hash of the text.
  `verifyQuote` accepts only user messages that follow such a marker. This is how messages the
  user typed are told apart from `sendUserMessage` text and from expanded templates.
- **Persistence order:** pi runs extension `message_end` handlers before it saves the message,
  so the message's entry ID is not available there. `turn_end` has `messageEntryId`. Phase 2's
  citation scan needs the ID, so read it in `turn_end`.
- **Context files:** editing `AGENTS.md` mid-session does not change the prompt. `/reload` does,
  through pi's own `project_context` patch. That is outside this extension's control.
- **Session data:** `getBranch()` returns the leaf-to-root path. The session header holds
  `cwd`. Entry IDs are 8-character hex strings and session IDs are UUIDs.
- **UI context:** pi copies its own properties, so a test stub must be a plain object, not a
  Proxy. See `test/harness.ts`. Set `h.confirmAnswer` to answer `confirm` dialogs, and read
  `h.confirms` to see them. The stub's `custom()` renders the component once without colors
  (recorded in `h.confirms`) and answers by pressing `y` or `n`.
- **Schemas:** `StringEnum` from `@earendil-works/pi-ai` returns a pi-schema type that TypeBox
  reads as `unknown`. Use the local `stringEnum()` in `src/index.ts`.
- **Fake model:** `fauxProvider()` from `@earendil-works/pi-ai`, then
  `services.modelRuntime.registerNativeProvider(faux.provider)` and
  `setRuntimeApiKey("faux", "x")`. See `test/harness.ts`.
- **One-off model calls**, for phase 5: `ctx.modelRegistry.complete(model, context)` is
  documented but not yet tried.
- **Tool results:** a `tool_result` handler that returns `content` replaces the result the model
  sees, and later requests keep earlier ones as a prefix. Pass `structuredContent` through, or
  it is dropped. Nested calls from codemode carry `parentToolCallId`.
- **Tree and compaction:** after `navigateTree()`, `getBranch()` is the new branch when
  `session_tree` fires. After `compact()`, the branch holds a `compaction` entry. The faux
  harness needs `keepRecentTokens: 1`, or `compact()` says the session is too small.
- **Flags:** `pi.getFlag()` is only meaningful from `session_start` on. In tests, pass
  `extensionFlagValues` to `createAgentSessionServices` (see `createHarness({ flags })`). On
  the CLI, put an extension's boolean flag before the prompt.
- **Session files:** pi writes `~/.pi/agent/sessions/--<cwd with / as ->--/<time>_<id>.jsonl`,
  unless `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting moves it.
  pi 1.8.0 never deletes them; only the `/resume` picker (`ctrl+d`) or the user does. The first
  line is the header with `cwd`. The leaf is the file's last entry, which gives the active
  branch. pi writes each entry as `{"type","id","parentId",...}` in that order, so
  `src/transcripts.ts` reads the tree with a regex and parses JSON only for lines with a query
  word. Sub-agents from `@tintinweb/pi-subagents` persist to the default directory too.
- **macOS paths:** `projectRoot()` returns real paths (`/private/var/...`) while tool paths and
  `ctx.cwd` may use `/var/...`. `src/deliver.ts` resolves symlinks on both sides.
- **`-ne` turns off model providers too.** The omlx provider is the extension at
  `~/.pi/agent/extensions/omlx`, so the pilot loads it with `-e`.

## Code map

| File | Holds |
| --- | --- |
| `src/index.ts` | Extension wiring: lifecycle, block storage, `tool_call` guard, the six tools, `sessions.jsonl` line, counters, reminder, `/memory` including `off`/`on`, `review`, `undo-review`, `relink`, the review's model call |
| `src/ops.ts` | `remember` (its checks in `prepareEntry`, shared with the review), `forget`, `restore`, `recall` (all four sources, `around`), and `maintain`, returning model text and display data |
| `src/review.ts` | Session eligibility, the review prompt, reply parsing, applying, the journal, crash recovery, undo |
| `src/sessionfile.ts` | Reads one past session file whole: header, active branch, token usage |
| `src/digest.ts` | The review and undo summaries. The selectable digest is 5c. |
| `src/relink.ts` | Finding and moving a moved repository's memory |
| `src/settings.ts` | The `memory` settings and the reminder thresholds |
| `src/store.ts` | Paths, entry and archive loading, `format.json`, `meta.json`, scope locks, `sessions.jsonl` merge, `counters.json` with its lock, `reviews.json`, open flags |
| `src/entry.ts` | Entry parsing, serializing, and comment-preserving updates; slugs; hashes |
| `src/quote.ts` | Quote verification, typed-input markers, pending rules |
| `src/block.ts` | Block text, budget order, overflow |
| `src/records.ts` | `record`, `flag`, and record search |
| `src/transcripts.ts` | Session file listing and backfill, the streaming BM25 scan, `around` |
| `src/deliver.ts` | Path-scoped delivery: glob and bash matching, delivery text, delivered set from the branch |
| `src/confirm.ts` | Yes/no dialog styled like the transcript notices |
| `src/safety.ts` | Checks for secrets, invisible characters, injection, and overlap with context files |
| `src/time.ts` | `until` parsing, renewal math, formatting |
| `src/project.ts` | Project root and ID, root commit |
| `src/fsutil.ts` | Atomic writes, `O_EXCL` locks with stale-lock breaking, JSONL |
| `test/harness.ts` | Real in-process pi sessions with the fake model |
| `pilot/` | Pilot scenarios, `run.sh` runner, `score.ts` scorer |

## Phase 2 as built

- **Preamble** (`src/block.ts`) has the citation rule.
- **Scan:** `turn_end` in `src/index.ts`, TUI only (print, json, rpc, and sub-agents log
  nothing, per the design's mode table). `citedSlugs()` and `logCitations()` in `src/ops.ts`.
  Slugs unknown to both active entries and the archive are dropped. Archived slugs are still
  logged, for the review.
- **Events:** `{type:"cite", slug, at, session, message}` in the entry's scope `events.jsonl`.
- **Folding:** `foldCitations()` in `src/ops.ts`, called by `maintain()` under the scope lock
  before the expiry step. `Store.unfoldedEvents()` reads from the byte offset in
  `<scope>/folded.json` up to the last complete line, so a torn line waits. A log shorter than
  the offset (replaced by hand) is read from the start. Each citation's time is its renewal
  base. Pending entries are not renewed.
- **Rate limit:** `mayRenew()` in `src/time.ts`. The half-window uses the window the renewal
  would grant (`RENEWAL_WINDOWS_DAYS[renewals]`), measured from `lastRenewed`, else `created`.
- **`/memory renew <slug>`:** `renewEntry()` in `src/ops.ts`. Adds a `manual` evidence item.
- **Tests:** units for `mayRenew`, ops tests for folding (four citations in a day → one
  renewal, log unchanged, torn lines, fixed entries), and the exit test in `test/e2e.test.ts`
  (`citation` suite), which drives real sessions with an injected clock (`createHarness({ now })`).
- **Not yet done:** `events.jsonl` and
  `folded.json` are read whole on each fresh block; fine for now, revisit if logs get large.

## Phase 3 as built

- **Snapshot:** the stored block gains `scoped`, the active path-scoped entries with their
  delivery text, so resume and fork deliver the same bytes the block named. Blocks from before
  phase 3 lack it and fall back to the entries on disk.
- **Index line** for a path-scoped entry says the text arrives with the first tool result that
  touches its paths. It does not mention recall (see "Index line wording" below).
- **Delivery:** `tool_result` in `src/index.ts`. `entriesForCall()` in `src/deliver.ts` matches
  `read`/`edit`/`write` by `input.path`, and `bash` by command tokens against each glob or its
  literal directory (`globDirectory()`). A parent directory alone does not match (`ls test` does
  not deliver `test/integration/**`). Relative globs are relative to the project root, absolute
  and `~/` globs to the filesystem. minimatch runs with `dot` and `matchBase`, so `*.sql`
  matches at any depth. Delivery works in every mode, including print and sub-agents.
- **Delivered set:** each delivery appends a `pi-mem/delivered` custom entry
  (`{slugs, toolCallId}`). `deliveredOnBranch()` walks the branch and resets at each
  `compaction` entry. It runs at `session_start`, `session_tree`, and `session_compact`.
- **Test root:** `--memory-test` (boolean, registered with `pi.registerFlag`) makes
  `session_start` read the root from `PI_MEM_TEST_ROOT`. The variable alone does nothing. With a
  test root, the `tool_call` guard still blocks writes into the real root.
- **Pilot:** five scenarios in `pilot/` share `pilot/shared/` (repo and seeded memory). Each
  scenario has `prompt.txt` and `expected.json` (`delivered`, `notDelivered`, `maxPerSlug`) and
  may add `repo/` or `memory/` overlays. `pilot/run.sh` seeds the project directory under the
  repo's encoded path. That matches `projectIdFor()` only while no `meta.json` disambiguates,
  which holds for a fresh root. The scorer reads `message_end` tool results and
  `entry_appended` markers and fails on model errors.
- **Pilot result, 2026-12-04:** delivery passed in every run on two local models,
  `omlx/Qwen3.8-27B-oQ4e-mtp` and `omlx/Inkling-2-Mini-oQ4e-mtp`. Each entry arrived once, in the
  first matching call, and never for unrelated files. One run per cell is not a compliance
  number (decision 1), but no run edited `001_users.sql` against `migration-style`.
- **Index line wording, decided by the pilot:** path-scoped index lines used to end with
  "or use recall". Models then called `recall` in the same reply as their first `read`, before
  delivery could arrive. A comparison over 3 rounds × 5 scenarios per model:

  | Model | With "or use recall" | Without |
  | --- | --- | --- |
  | Qwen3.8 27B | 5 of 15 runs | 1 of 15 |
  | Inkling 2 Mini | 3 of 15 | 0 of 15 |

  The phrase is gone. Rule-following did not drop without it. A unit test keeps it out.
- **Scorer:** a `notDelivered` entry fails a run only when no call touched its paths. Inkling
  explored `test/integration/` during the migration task, and delivering `integration-band` there
  was correct. `score.ts` judges touches with `entriesForCall()` from the block's `scoped` list and
  the session header's `cwd`. It also fails when a call touched an entry's paths and the entry
  never arrived.
- **Not done:** arms B to E (decision 1), compaction scenarios in the pilot.

## Forget confirmation (decision 6)

- **Why:** in one pilot run Qwen followed `migration-style`, then called `forget` on it, quoting
  "Keep the change minimal." from the task prompt. The quote check passed, because the user did
  type those words. Json mode refused only because it is read-only. In the TUI it would have
  archived the entry silently.
- **Flow:** `forget` in `src/ops.ts` takes an optional `confirm` callback, called after the quote
  passes and the entry is found, before the lock. Declining returns `ok: false` telling the model
  to keep following the entry and not to ask again unless the user does. A failed quote never
  opens the dialog. The tool in `src/index.ts` refuses when `!ctx.hasUI`. `/memory forget` does
  not ask, since the user typed it. The tool description says the quote must be the user asking to
  drop the entry, not a conflict between an entry and a task.
- **Dialog:** `confirmDisplay()` in `src/confirm.ts`. In the TUI it is a `ctx.ui.custom`
  component that draws a `MemoryDisplay` with `renderDisplay()`, so it looks like the transcript
  notices: amber `◇ forget <scope> memory? · <slug>`, the body in plain text, dim notes (the
  quoted words, how to restore), then Yes/No. Keys: arrows and enter, `y`/`n`, escape answers no.
  It reports pi as blocked with kind `permission`. In RPC it falls back to `ctx.ui.confirm` with
  plain text.
- **Why not pi's `confirm()`:** it joins title and message into one string and draws it all in
  accent bold, and its options (`signal`, `timeout`, `blockedKind`) cannot change that. Embedding
  our own ANSI codes in the strings does override the color (tested), but it depends on pi not
  stripping them, and RPC clients would show the raw codes. pi's `ExtensionSelectorComponent`
  already supports a plain `description`, which pi does not pass through to extensions. If pi
  adds that, switch back to `confirm()`. The user decided to keep the custom dialog.
- **Building it:** use the `theme` passed to the `custom` factory. pi's `DynamicBorder`,
  `keyHint`, and `rawKeyHint` read a global theme that is unset outside the TUI and throw
  "Theme not initialized", so `confirm.ts` draws its own border and hint line.
- **Verified in the real TUI, 2026-12-04:** the user declined a `forget` quoting an unrelated
  message (the entry stayed), confirmed a real one (archived), and approved the dialog's look.
  The test entry `pilot-scenarios-location` has two archived copies in the user's real memory.
  They are harmless and can stay.

## Phase 4 as built

- **Tools:** `record(title, body)` writes `records/<UTC stamp>-<slug>.md` with `title`,
  `created`, and `session` frontmatter, body up to 20,000 characters, checked for secrets,
  invisible characters, and injection. `flag(note)` appends `{note, session, message, at}` to
  `flags.jsonl`, where `message` is the newest user message on the branch. Both refuse when
  headless (decision 2) or outside a project; `flag` also refuses under `/memory off`.
- **`recall`:** sources `entries`, `archive`, `records`, `transcripts`, default all, plus
  `around` and `include_tools`. Output order: entries and archive, then up to 5 records (body cut
  at 2,000 characters), then up to 20 chat hits. Tails say how many were not shown, when the scan
  hit its time limit, and how to use `around`. `recall()` in `src/ops.ts` now takes an options
  object; the transcript list is a callback so ops stays free of pi types.
- **Scan:** `searchTranscripts()` streams with `readline`, newest file first, checks the time
  limit per line, and honors the tool's abort signal. Documents for BM25 are every chat message
  scanned, matched or not. A whole query phrase scores 1.5×. Branch labels are known only for
  files read to the end; a file cut off by the limit labels its hits `unknown`.
- **`around`:** takes `<session>/<message>` (a session prefix works) or a bare message ID. Shows 3
  messages before and after, following the active branch at forks, else the newest child. Text is
  cut at 1,500 characters, tool output at 500.
- **`sessions.jsonl`:** written off the start path at every `session_start` whose session ID is
  not listed yet: `{session, file, cwd, started, subagent?}`. `/memory off` and `on` append
  `{session, off}`; `Store.sessions()` merges lines by ID, later fields winning.
- **`counters.json`:** `{sessions, flags, tokens}`, TUI only, under `locks/counters-<id>.lock`
  with a 500 ms wait. A busy lock keeps the delta in memory for the next turn. A session counts
  once, at the turn where it reaches 3 user messages (`MIN_REVIEW_MESSAGES`), marked with a
  `pi-mem/counted` entry so resume does not count it again. Tokens are input + output + cache
  writes per turn, not cache reads. `flag` adds 1. `/memory off` subtracts a counted session and
  `on` adds it back. Phase 5 must decrement these as it reviews sessions and clears flags.
- **`/memory off`:** a `pi-mem/off` entry (`{off: true|false}`, last wins), read at
  `session_start` so reload and resume keep it. Stops citations, counters, and `flag`. Entries
  are still injected and delivered. The footer says `off`.
- **Footer:** `memory: N sessions, N flags, N pending, ...`. The review reminder notification
  and its thresholds are phase 5.
- **Exit check:** `test/e2e.test.ts` "records, transcripts, and flags" finds a phrase from a past
  session with `recall` and walks `around` it. `test/transcripts.test.ts` scans a 20 MB file
  while a 1 ms timer keeps firing (the TUI is not blocked), and checks the time limit stops early.
- **Choices made without asking the user** (said in the phase 4 summary; revisit if the user
  objects):
  - `/memory on` exists to undo `/memory off`. The design lists only `off`.
  - Sessions marked off are also hidden from transcript search, not only from the review.
  - The current session is never searched: its text is already in context.
  - The token counter leaves out cache reads, so long cached sessions do not trip the 500K
    reminder on reads alone.
- **Backfilled sessions carry no sub-agent mark.** Only sessions started after phase 4 have a
  `sessions.jsonl` line. Older sub-agent sessions found by backfill look like normal ones. Phase 5
  should treat a header with `parentSession` as a hint, or review only listed sessions.
- **Benchmark method:** a throwaway `test/dbg.ts` called `listTranscripts()` with the real session
  directories and `searchTranscripts()` with `timeLimitMs: 60000`, for queries from rare ("fillet
  radius") to common ("the"). Repeat it if search feels slow.
- **Not done:** the BM25 index (decision 9); a real TUI check of `record`, `flag`, `/memory off`,
  `/memory on`, the `/memory` review-queue line, and the footer counters.

## Phase 5a and 5b as built

- **Settings** (`src/settings.ts`): `memory.reminder.{sessions,flags,tokens}` and
  `memory.review.{model,autoApply,tokenBudget,minMessages}`, read at each session start from pi's
  global settings only. `review.model` is `provider/id` as `pi --list-models` shows it.
  `findReviewModel()` takes an exact ID first; otherwise an ID without its date suffix (the
  `claude-code` provider lists `claude-haiku-4-5-20251001`, not `claude-haiku-4-5`) picks the
  newest dated version. A model pi does not list stops the review before it starts, with a hint
  that a local server may be down. `minMessages` also sets when a session
  counts (it replaced the `MIN_REVIEW_MESSAGES` constant, which stays exported as the default).
- **Reminder:** `remind()` in `src/index.ts` notifies once per session in the TUI, at session
  start, after each counter update, and after a flag, when any threshold is reached. Not when
  `/memory off`.
- **`reviews.json`** is `{sessions: {<id>: {at, through, run}}}`, not a plain list, so a flag
  can be cleared without rewriting `flags.jsonl`: `Store.openFlags()` drops flags whose session
  was reviewed after the flag's time. `flags.jsonl` stays append-only.
- **Eligibility:** `eligibleSessions()` lists `sessions.jsonl` lines with a `file`, not
  `subagent`, not `off`, not current, not in `reviews.json`, oldest `started` first. Backfilled
  sessions from before phase 4 have no line, so the review never reads them (the handoff's
  earlier suggestion). The message count needs the file, so short sessions are skipped at load
  and stay eligible in case they were resumed and grew.
- **Prompt:** `REVIEW_SYSTEM` asks for one JSON object `{entries, renewals}`. The user part has the
  existing entries (marked as in or not in that session's own block, from its `pi-mem/block`
  entry) with their quotes, the session's open flags, the context files loaded for the session's
  cwd (`loadProjectContextFiles`, cached per run), and the transcript: typed and untyped user
  messages labeled with their IDs, assistant text, one line per tool call, tool output cut to 300
  characters. A transcript too long for `min(tokenBudget, 60% of contextWindow)` keeps its first
  40% and its end.
- **Model call:** `ctx.modelRegistry.complete(model, {systemPrompt, messages})`. Input tokens
  are `input + cacheRead + cacheWrite` from `usage`. `complete()` does not throw when the server
  is down: it returns `stopReason: "error"` (tested 2026-12-05: "connect ECONNREFUSED" in about
  60 ms), and the `ask` callback in `src/index.ts` turns that into a throw. A failed call stops
  the run at once (`stoppedBy: "model"`, `modelError`) before anything is written for that
  session, so it and every later session stay for the next run; the summary says to run the
  review again once the model is available. A reply without the JSON object skips only that
  session, which stays unreviewed for the next run, and the run goes on. The budget check
  estimates 4 characters per token before each call and always allows the first.
- **Applying:** entries go through `prepareEntry()` with `via: "review"`: the same safety, quote,
  pending, context-file, slug, duplicate, and close-match checks as `remember`. A close match
  is skipped (no `distinct` retry; 5c's merges handle it). Renewals pass `mayRenew()` with the
  session's last entry time as the base, and a run renews an entry at most once.
- **Modes:** TUI with `autoApply` and a 64K+ context window: `apply`. `autoApply: false` or a
  small window: `propose-pending` (entries saved as pending, renewals listed, not applied). Print,
  json, and rpc: `dry-run` (no lock, no journal, nothing written).
- **Journal:** `archive/reviews/<project-id>/<run stamp>/journal.jsonl` with `start`, then per
  session `proposals`, a `backup` line before each file's first change in that session (a copy in
  `backups/`, or none when the file did not exist), and `done` with the counter delta; then
  `end`, and `undone` after an undo. `reviews.json` is backed up like an entry.
- **Counters:** a reviewed session subtracts 1 session and its tokens only if it carries a
  `pi-mem/counted` entry, plus its open flags. Undo adds back the sum of the run's `done` deltas.
- **Recovery:** at the start of a run, a journal without `end` has its unfinished session's backups
  restored, then its recorded proposals applied again, with no model call.
- **Undo:** `/memory undo-review` takes the newest run without `undone`, holds the review lock
  and both scope locks, restores backups newest first so the oldest copy wins, and removes
  files that did not exist. Repeat for earlier runs. It does not check whether a file changed
  after the run; a later hand edit to a file the run touched is overwritten.
- **Relink:** after the root-commit lookup at session start, `relinkCandidate()` looks for
  another project with the same root commit whose root path no longer exists and that has
  entries, records, flags, or archives. If one exists, the footer says `relink?` and a
  notification names the command. `relink()` refuses if this project already has memory,
  moves the project, archive, and review-run directories, keeps the new directory's
  `sessions.jsonl` lines, and records the old path as an alias.
- **Exit check:** `test/e2e.test.ts` "review" runs 5 real sessions; the third has an unsaved
  rule. The reminder fires, `/memory review` makes 5 model calls without touching the
  conversation, saves the entry with `via: review` evidence, shows the quote and session in the
  summary, and `/memory undo-review` removes it and restores `reviews.json` and the counters.
  `test/review.test.ts` covers the rest, including recovery and newest-first undo.
- **Not yet checked for real:** a review against a real model and real sessions. The prompt
  has not been tuned. Run `/memory review` in a project with several sessions, and check what
  it saves. `pi -p "/memory review"` should give a dry run (untested: it depends on pi running
  extension commands in print mode). The agent cannot run a real-memory check itself: the
  `tool_call` guard blocks bash commands that name the memory root.

## Phase 1 gaps

- **Not yet checked in a real session:**
  - `/memory` output and the footer in the real TUI. The `remember`, `forget`, and `recall`
    renders and the forget dialog were seen working on 2026-12-04;
  - real cache-read token numbers from Anthropic. The tests prove the requests are identical,
    which is what caching needs, but they do not measure cache hits.
- **Missing pieces:**
  - Migrations: only format 1 exists. A newer `format.json` makes the store read-only.
  - `/memory arm` is not built. Drop it (decision 1).
- **Retry path:** when `forget` loses a race, it retries with manual evidence instead of the
  quote. This is harmless but loses the quote.

## Remaining phases

Phases 2 to 4, 5a, and 5b are done. See the "as built" sections above. Their original
plans are in `docs/design-plan.md` and in git history of this file.

### Phase 5: review, split into four parts

The design's phase 5 is too large for one step. The user agreed (2026-12-05) to split it. Each
part is usable on its own. **5a and 5b are done** (built together, commit `c94e80b`). The design's
phase 5 exit check is split: "finds a missed entry" and "undo restores every file" belong to 5b
(passing in tests); "every digest item shows its evidence" belongs to 5c.

**5b in real use** (decision 10: no dedicated check). When the user reports on a review, look
at what it saved, held, and skipped, and whether quotes failed verification (the model must copy
the user's words exactly). Tune `REVIEW_SYSTEM` in `src/review.ts` from what it gets wrong.
`/memory undo-review` reverses a run. `memory.review.autoApply: false` makes new entries land as
pending, if the user wants a more cautious setting.

- **5a. Reminder, settings, eligibility, relink.** No model calls. The `review.*` and
  reminder settings; the reminder notification when a threshold is crossed (5 sessions,
  10 flags, 500K tokens); `eligibleSessions()` from `sessions.jsonl` and `reviews.json`, which
  skips sub-agent, off, current, and short sessions; `/memory relink <old-path>` and the
  footer offer for it.
- **5b. Review engine, with missed entries and renewals only.** The per-session transcript
  from the active branch, with that session's flags and the entries it could see; one
  `ctx.modelRegistry.complete()` call per session with a strict JSON reply; the journal and
  backups under `archive/reviews/<ts>/`; `reviews.json`; counter decrements; crash recovery;
  `/memory undo-review`; proposal-only output in print, json, and rpc mode. Exit: a review over
  5 sessions finds a missed entry, and undo restores every file.
- **5c (next). Digest, and changes that can become digest items.** The digest UI (pending
  entries, hash mismatches, met conditions, entries ending within 7 days, accept or renew,
  60-day snooze), then merges, contradictions, drift rewrites, and trims, each a digest item when
  the entry was written or edited by hand. Exit: every digest item shows its evidence.
  Starting points:
  - `src/digest.ts` holds the 5b summary (`reviewDisplay`) to grow from.
  - New proposal kinds go into `Proposals`, `parseProposals`, `REVIEW_SYSTEM`, and
    `applyProposals()` in `src/review.ts`. Every write must call `journal.backup()` first, so
    undo covers it.
  - The digest needs a multi-select. pi's `ctx.ui.select` is single-choice, so build it with
    `ctx.ui.custom` like `src/confirm.ts`.
  - Snoozes need a new file (for example `snoozed.json`), written under the review lock and
    backed up.
  - 5b skips close-match proposals; merges should pick them up.
  - Hash mismatches: re-check each evidence item's `messageHash` against its session file when
    the file still exists (`loadSession()` gives the branch).
- **5d. Promotions and skills.** Promotion to `AGENTS.md` or `docs/` as an uncommitted edit
  (refused when the target has unstaged changes), project to global, and private skills
  through `resources_discover`.

`ctx.modelRegistry.complete(model, context)` was verified on 2026-12-05 in a throwaway faux
session: it works from a slash command, returns `usage`, and adds nothing to the session.
`resources_discover` fires after `session_start` with reason `startup`.

## Testing approach

- `test/units.test.ts` covers pure logic.
- `test/ops.test.ts` covers the store, including two-session concurrency.
- `test/transcripts.test.ts` covers the scan (branches, ranking, streaming, time limit),
  `around`, backfill listing, records, flags, and counters, against hand-written session files.
- `test/e2e.test.ts` drives real pi sessions. Slash commands run through `session.prompt("/memory off")`.
  `sessions.jsonl` is written off the start path, so tests poll for it briefly. Queue model turns with `h.respond(...)`: a
  string is a text reply, and `{tool, args}` is a tool call. Inspect `h.requests` to see
  exactly what pi sent. `memorySection()` replays system messages to get the current block.
- Debug in a test file, not in `/tmp`, so imports resolve: write `test/dbg.ts`, run
  `node test/dbg.ts`, then delete it. To see a TUI component in real colors, import `initTheme`
  from the package and `theme` from
  `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js`, call
  `initTheme("dark")`, and render it.
- **Pilot:** start the omlx server, then `pilot/run.sh [--model <pattern>] [scenario...]`. Logs
  are in `pilot/out/<timestamp>/`, which git ignores. A full run takes about 2 minutes on Qwen.

## Reminder for the user

**Switch the memory settings back to the defaults** once the review is trusted, and before
calling phase 5 done. The test settings from decision 10 change how the review behaves, so
5c and 5d should not be judged on them alone. In pi's global settings (a symlink into the
dotfiles repo; edit and commit it there):

- Remove `memory.review.autoApply: false`. The default, `true`, applies new entries and
  renewals automatically; `/memory undo-review` still reverses a run.
- Remove `memory.reminder.sessions: 2`. The default is 5 sessions.
- Keep or remove `memory.review.model`. Without it, the review uses the session's current model.

Whoever continues: raise this with the user at the start of each session until it is done, then
delete this section.
