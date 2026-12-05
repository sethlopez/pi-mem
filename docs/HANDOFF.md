# Handoff: pi-mem

Status as of 2026-12-05. Phases 1 to 4 of 5 are built and committed. The phase 3 pilot passed on
two local models, and the model's `forget` now asks the user in a dialog. Phase 4 passed its exit
check in tests but has not been tried in a real TUI session. **Next: phase 5** (see "Remaining
phases"). This file covers the state of the work, what was learned about pi, the
decisions made with the user, and the remaining phases.

- Design: `docs/design-plan.md`, a copy of the user's plan. It is the source of truth except
  where this file records a decision.
- Usage: `README.md`.
- Verify: `npm run check`, which runs typecheck and every test. 77 tests. The "under 50 ms with
  200 entries" test is timing-sensitive and fails when the machine is heavily loaded (seen at
  load average ~200, also without phase 2 code). Rerun it alone before suspecting a regression.

## Rules for whoever continues

- Pi is 1.8.0. The dev dependencies pin `@earendil-works/*` to 1.8.0. When pi updates, bump
  those dependencies and rerun `npm run check` before trusting anything below.
- The package loads through `"~/projects/pi-mem"` in `packages` in
  `~/dotfiles/pi/dot-pi/agent/settings.json`. That file is a symlink into the dotfiles repo.
  Edit and commit it there, and follow `~/dotfiles/AGENTS.md`.
- Memory lives in `~/.pi/agent/memory/`. Never write there in tests. Tests pass a temp `root`
  to `createMemoryExtension()`.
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
| `src/index.ts` | Extension wiring: lifecycle, block storage, `tool_call` guard, the six tools, `sessions.jsonl` line, counters, `/memory` including `off`/`on` |
| `src/ops.ts` | `remember`, `forget`, `restore`, `recall` (all four sources, `around`), and `maintain`, returning model text and display data |
| `src/store.ts` | Paths, entry and archive loading, `format.json`, `meta.json`, scope locks, `sessions.jsonl` merge, `counters.json` with its lock |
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

## Phase 1 gaps

- **Not yet checked in a real session:**
  - `/memory` output and the footer in the real TUI. The `remember`, `forget`, and `recall`
    renders and the forget dialog were seen working on 2026-12-04;
  - real cache-read token numbers from Anthropic. The tests prove the requests are identical,
    which is what caching needs, but they do not measure cache hits.
- **Missing pieces:**
  - Migrations: only format 1 exists. A newer `format.json` makes the store read-only.
  - `meta.json` is written, but `/memory relink` and the footer offer for it are phase 5.
  - `/memory arm` is not built. Drop it (decision 1).
- **Retry path:** when `forget` loses a race, it retries with manual evidence instead of the
  quote. This is harmless but loses the quote.

## Remaining phases

Phases 2 to 4 are done. See the "as built" sections above. Their original
plans are in `docs/design-plan.md` and in git history of this file.

### Phase 5: review (next)

Everything in the design's Review section: the journal and backups, `/memory undo-review`,
the digest UI, promotions as uncommitted edits, private skills through `resources_discover`,
`/memory relink`, and `review.*` settings. Model calls go through `ctx.modelRegistry.complete`,
which should be verified first. Session eligibility reads `sessions.jsonl`: skip `subagent` and
`off` sessions and the current one. Decrement `counters.json` (`Store.addCounters` with negative
deltas) for each reviewed session and cleared flag. `src/transcripts.ts` already parses session
trees and can feed the per-session transcript.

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
