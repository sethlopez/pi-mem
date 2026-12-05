# Handoff: pi-mem

Status as of 2026-12-04. Phases 1 to 3 of 5 are built and committed, and the phase 3 pilot passed
5 of 5 on the local model (see "Phase 3 as built"). This file covers the state of the
work, what was learned about pi, the decisions made with the user, and the remaining phases.

- Design: `docs/design-plan.md`, a copy of the user's plan. It is the source of truth except
  where this file records a decision.
- Usage: `README.md`.
- Verify: `npm run check`, which runs typecheck and every test. 50 tests. The "under 50 ms with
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
2. **Headless sessions cannot write.** In print and json mode, `remember`, `forget`, and
   `restore` refuse, and `recall` still works. Sub-agents run headless:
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
- **macOS paths:** `projectRoot()` returns real paths (`/private/var/...`) while tool paths and
  `ctx.cwd` may use `/var/...`. `src/deliver.ts` resolves symlinks on both sides.
- **`-ne` turns off model providers too.** The omlx provider is the extension at
  `~/.pi/agent/extensions/omlx`, so the pilot loads it with `-e`.

## Code map

| File | Holds |
| --- | --- |
| `src/index.ts` | Extension wiring: lifecycle, block storage, `tool_call` guard, the four tools, `/memory` |
| `src/ops.ts` | `remember`, `forget`, `restore`, `recall`, and `maintain`, returning model text and display data |
| `src/store.ts` | Paths, entry and archive loading, `format.json`, `meta.json`, scope locks |
| `src/entry.ts` | Entry parsing, serializing, and comment-preserving updates; slugs; hashes |
| `src/quote.ts` | Quote verification, typed-input markers, pending rules |
| `src/block.ts` | Block text, budget order, overflow |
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
- **Not yet done:** `/memory off` (phase 4) so the scan has no off switch yet. `events.jsonl` and
  `folded.json` are read whole on each fresh block; fine for now, revisit if logs get large.

## Phase 3 as built

- **Snapshot:** the stored block gains `scoped`, the active path-scoped entries with their
  delivery text, so resume and fork deliver the same bytes the block named. Blocks from before
  phase 3 lack it and fall back to the entries on disk.
- **Index line** for a path-scoped entry now says the text arrives with the first matching tool
  result, or use recall.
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
- **`forget` asks the user (decision 6).** In one Qwen run, the model followed `migration-style`,
  then called `forget` on it, quoting "Keep the change minimal." from the task prompt. The quote
  check alone would have passed in the TUI. Now the `forget` tool asks with `ctx.ui.confirm` after
  the quote passes, showing the entry and the quote. In the TUI the dialog is `confirmDisplay()`
  (`src/confirm.ts`), a `ctx.ui.custom` component that draws a `MemoryDisplay` with
  `renderDisplay()`, so it looks like the transcript notices. Pi's `confirm()` draws title and
  message in accent bold. RPC falls back to `ctx.ui.confirm`. Keys: arrows and enter, `y`/`n`,
  escape answers no. Build it with the injected `theme`: pi's `DynamicBorder` and `keyHint` read a
  global theme that is unset outside the TUI and throw "Theme not initialized". Declining returns an error that tells the
  model to keep following the entry. With no UI it refuses. `/memory forget` does not ask: the user
  typed it. The tool description also says the quote must be the user asking to drop the entry,
  not a conflict with a task.
- **Not done:** arms B to E (decision 1), compaction scenarios in the pilot.

## Phase 1 gaps

- **Not yet checked in a real session:**
  - the tool renders, `/memory` output, and the footer in the real TUI;
  - real cache-read token numbers from Anthropic. The tests prove the requests are identical,
    which is what caching needs, but they do not measure cache hits.
- **Missing pieces:**
  - Migrations: only format 1 exists. A newer `format.json` makes the store read-only.
  - `meta.json` is written, but `/memory relink` and the footer offer for it are phase 5.
  - `/memory off` and `/memory arm` are not built. Drop `arm` (decision 1).
- **Retry path:** when `forget` loses a race, it retries with manual evidence instead of the
  quote. This is harmless but loses the quote.

## Remaining phases

### Phase 2: citation and renewal (done, see "Phase 2 as built")

- **Preamble:** add the citation rule. Cite an entry the model acts on as `[mem: <slug>]`, in
  chat replies only, never in code, commits, PR text, or tool arguments. The preamble is in
  `src/block.ts`. Changing it changes every new block, which is fine.
- **Scan:** in `turn_end`, read `event.message`. If it is an assistant message whose
  `stopReason` is not `aborted` or `error`, scan only its `type: "text"` blocks with
  `/\[mem: ([a-z0-9-]+)\]/g`. Keep slugs that are in the block (`built.slugs`) or on disk, and
  ignore the rest.
- **Events:** append `{type:"cite", slug, at, session, message: messageEntryId}` to that scope's
  `events.jsonl`. Skip in headless modes and when `/memory off` is set.
- **Folding:** in `maintain()`, under the lock, fold new cite events into frontmatter before the
  expiry step. Track how far folding got, for example with a byte offset in
  `counters.json` or a `folded` file per scope. Never rewrite `events.jsonl`, which other
  sessions append to.
- **Rate limit:** a citation renews only when at least half the current window has passed since
  `lastRenewed`, and when no renewal happened earlier the same local calendar day. Use
  `renew()` in `src/time.ts` for the math. Entries with `renewable: false` never move.
- **`/memory renew <slug>`:** one step with no rate limit. For a fixed entry, ask for a new end
  with `ctx.ui.input`, as `restore` does.
- **Exit test:** a cited entry's `expires` moves by the right window at the next fresh block,
  and four citations in one day renew it once. Add it to `test/e2e.test.ts` with fake-model
  replies that contain `[mem: x]`.

### Phase 3: delivery and the pilot (done, see "Phase 3 as built")

- **Path-scoped delivery:** in a `tool_result` handler for `read`, `edit`, and `write` (match
  `event.input.path`) and for `bash` (match command tokens against each glob or its directory
  part), append the entry's full text to the result's `content`. Pi ships `minimatch`, but add
  it as a dependency rather than relying on pi's copy.
- **Delivered set:** deliver each entry once per branch. Rebuild the set from the active branch
  on `session_tree` and clear it on `session_compact`. Store deliveries as custom entries so
  the branch walk finds them.
- **Pilot:** scenario directories, each with a repo, seeded memory, a prompt, and
  `expected.json`, plus a bash runner using `pi --mode json`. Honor a test memory root only
  behind a CLI flag registered with `pi.registerFlag`. The env var alone must not be enough,
  so a repo's `.envrc` cannot redirect memory.

### Phase 4: records, transcripts, flags

- **New tools:** `record` and `flag`.
- **`sessions.jsonl`:** written at `session_start`. Mark a session as a sub-agent when it is
  headless (`ctx.mode !== "tui" && ctx.mode !== "rpc"`).
- **`counters.json`:** updated at `turn_end` under a short lock. It feeds the footer.
- **Transcript search** in `recall`: stream JSONL files line by line, stop at 50 hits or 2
  seconds, label hits from abandoned branches, and support `around` and `include_tools`. Build
  a BM25 index past 50 MB.
- **`/memory off`:** a custom entry marking the session.

### Phase 5: review

Everything in the design's Review section: the journal and backups, `/memory undo-review`,
the digest UI, promotions as uncommitted edits, private skills through `resources_discover`,
`/memory relink`, and `review.*` settings. Model calls go through `ctx.modelRegistry.complete`,
which should be verified first.

## Testing approach

- `test/units.test.ts` covers pure logic.
- `test/ops.test.ts` covers the store, including two-session concurrency.
- `test/e2e.test.ts` drives real pi sessions. Queue model turns with `h.respond(...)`: a
  string is a text reply, and `{tool, args}` is a tool call. Inspect `h.requests` to see
  exactly what pi sent. `memorySection()` replays system messages to get the current block.
- Debug in a test file, not in `/tmp`, so imports resolve: write `test/dbg.ts`, run
  `node test/dbg.ts`, then delete it.
