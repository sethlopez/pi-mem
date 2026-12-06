# pi-mem

Private memory for pi, per project and global. It lives under `~/.pi/agent/memory/`, never
inside a repository, and never changes the system prompt in the middle of a conversation.

Phases 1 to 4 of the design plan are built: the store, the snapshot, the `remember`, `revise`,
`forget`, `restore`, `recall`, `record`, and `flag` tools, the safety checks, the `/mem` commands,
citation-driven renewal, path-scoped delivery through tool results, search over past session
transcripts, and the review queue's bookkeeping. Of phase 5, the review engine is built: it saves
missed entries, renews relied-on ones, merges duplicates, resolves contradictions, rewrites
drift, trims over-budget scopes, finds met conditions, proposes promotions to the
repository or to global memory, and notes procedures that could become private skills, with
undo. So is the digest, which holds whatever needs you.

## Install

```jsonc
// ~/.pi/agent/settings.json
"packages": ["~/projects/pi-mem"]
```

Run `npm install` in this directory first.

## How it works

- **One block per conversation.** At the start of a new conversation the extension archives
  expired entries, builds the memory block, and stores it in the session. Reload, resume, and
  fork reuse the stored bytes. `remember` writes to disk, and the next new conversation picks it
  up. The block is a named `memory` prompt section, so pi sends it once and never patches it.
- **Tiers.** `global/entries/` applies everywhere. `projects/<id>/entries/` applies to one
  repository. The ID comes from the main repository root, so every worktree shares it. The
  home directory has no project memory.
- **Entries are markdown files.** Write one by hand and it becomes a permanent instruction named
  after the file. Code edits only its own frontmatter fields and keeps comments and key order.
- **Evidence.** `remember`, `forget`, and `restore` need a quote of the user's own words. Code
  checks that the quote appears in a message the user typed on the active branch, then copies the
  message ID, time, and hash. Doubtful quotes save the entry as `pending`, and pending entries are
  not injected. When the model calls `forget`, a dialog shows the entry and the quote, and nothing
  is archived unless the user confirms. Without a UI, the model's `forget` refuses.
- **Reasons.** An entry may carry a `why`: one sentence, at most 140 characters, that the model
  infers when the reason is clear and omits otherwise. It has no quote. The prompt shows it under
  the body, so the model can apply the entry to cases the text does not name.
- **Revise.** When you ask to change an entry, the model calls `revise` with the fields to change:
  text, title, why, until, condition, or paths. No quote and no dialog; the tool description says
  to use it only when you ask. The entry keeps its slug, evidence, and renewals, and the old
  version goes to the archive as `revised`. A revision counts as your newest word: the review does
  not rewrite it back to older quotes, and changes it proposed before the revision are dropped.
- **Expiry.** New entries last 7 days unless the user gave an end (`3d`, `friday`, `2026-12-18`,
  `permanent`). Restating an entry renews it: 7, 14, 28, then 56 days, then permanent. Expired
  entries move to `archive/`. Nothing is deleted.
- **Citation.** The preamble asks the model to cite an entry it acts on as `[mem: <slug>]` in its
  chat reply. In the TUI, each finished reply is scanned, and known slugs are appended to the
  scope's `events.jsonl`. The next fresh block folds them in: a citation renews only when half
  the current window has passed since the last renewal and none happened earlier that local day.
  Entries with a fixed end never move. `folded.json` records how far the log was read; the log
  itself is never rewritten.
- **Path-scoped entries.** An entry with `paths` appears in the prompt as an index line. Its full
  text is appended to the result of the first `read`, `edit`, `write`, or `bash` call on the
  branch that touches a matching path. Relative globs are relative to the project root. A `bash`
  command matches when a token matches a glob or names the glob's literal directory or a path
  under it. Each entry is delivered once per branch: a `pi-mem/delivered` session entry records
  it, `/tree` rebuilds the set from the new branch, and compaction resets it. Calls made from
  inside other tools, such as codemode scripts, never deliver.
- **Guards.** Agent `write` and `edit` calls into the memory root, and `bash` commands that name
  it, are blocked. Entries are rejected if they contain secrets, invisible Unicode characters,
  injection patterns, or anything a loaded context file already says.
- **Records and flags.** `record` saves an investigation result to `projects/<id>/records/`
  under a UTC timestamp. `flag` appends a note to `flags.jsonl` for the review. Neither is ever
  injected; `recall` finds records.
- **Transcript search.** `recall` also searches this project's past pi sessions: user messages
  and assistant replies, plus tool output with `include_tools`. It reads the sessions listed in
  `sessions.jsonl` and any older files in pi's session directory whose recorded cwd is inside the
  project. Files stream line by line, newest first, and a line is parsed only when it contains a
  query word. Matches are ranked with BM25 across everything scanned, and the scan stops after 2
  seconds and says how far it got. Hits name `<session>/<message>`, say when they are on an
  abandoned branch, and `around: "<session>/<message>"` returns the messages before and after.
  The current session and sessions marked `/mem off` are skipped.
- **Review bookkeeping.** Each session appends one line to the project's `sessions.jsonl` at
  start, marked `subagent` when headless. In the TUI, `counters.json` counts sessions with at
  least 3 user messages, flags, and conversation growth in tokens, updated at `turn_end` under a
  short lock. Growth is each reply's prompt (input, cache reads, and cache writes) minus the
  previous reply's, so cache expiry adds nothing and output counts once it is part of the next
  prompt. A session's tokens are added when it is counted, so sessions too short to review add
  none. The footer shows them. Once per session, crossing a threshold (5 sessions, 10 flags, or
  500K tokens) shows a notification.
- **Review.** `/mem review` reads unreviewed sessions oldest first, one model call each,
  outside the conversation, until its token budget is spent. Sub-agent sessions, sessions marked
  `/mem off`, the current session, and sessions under 3 user messages are skipped. The model
  sees the active branch (tool output cut to excerpts), which user messages were typed, the
  session's flags, the existing entries, and the context files. It proposes entries the user
  explicitly scoped beyond a task that the agent did not save itself (a backstop, not a source of new rules;
  they wait as pending unless `autoAddEntries` is on), and renewals for entries the session relied on. Every proposed entry goes
  through the same checks as `remember`, including the quote. Renewals are rate-limited from the
  session's date, at most one per entry per run. It also proposes changes to existing entries:
  merging duplicates (evidence and the longest end are kept), archiving the older side of a
  contradiction (the entry you said last wins), rewriting an entry that says more than its quotes
  (drift), archiving low-value entries when a scope is over its prompt budget (trims), and
  archiving an entry whose `until` condition a typed message says is met (with that quote as
  evidence), and adding a reason to an entry that has none when the session makes it clear.
  These apply automatically unless they would drop or rewrite an entry you wrote or edited by hand, or `autoMaintain` is off; then they wait in the digest. Met conditions always wait.
  It can also propose promoting a project entry: into `AGENTS.md` or a markdown file under
  `docs/` when you said it belongs in the repository's instructions, or to global memory when you
  said it applies everywhere. Promotions always wait in the digest. Removed entries go to the
  archive (`merged`, `superseded`, `trimmed`, `met`, `promoted`) and `restore` brings them back. The session then goes into `reviews.json`, its
  flags are cleared, and the counters drop. Every changed file is backed up first under
  `archive/reviews/<project>/<run>/` with a journal, so `/mem undo-review` puts back each run,
  newest first, and a crashed run is finished from its journal at the next review. In print,
  json, and rpc mode the review only lists what it would do.
- **Digest.** After a review, and with `/mem digest` at any time, one list of what needs you:
  pending entries, entries whose source message changed in its session file, renewals and entry
  changes the review held, and entries ending within 7 days once half their window has passed. Each item shows its evidence: the quote, its session and date, and how many sessions
  and restatements back it. Select any to activate, keep, or renew; a fixed end asks for a new
  one. A held change shows every entry it touches with that entry's evidence. Unselected pending,
  changed-evidence, and change items wait 60 days (`digest.json`), unselected
  held renewals are dropped, and expiring entries simply expire. The changes go through a review
  journal, so `/mem undo-review` reverses them. Outside the TUI the digest is a list only.
- **Promotions.** An accepted promotion to the repository adds the text to the target file in
  the session's worktree, under the heading the model named if the file has it, else at the end,
  as an uncommitted change for `git diff`. The entry is archived as `promoted`. It is refused, and
  keeps waiting, while the file has unstaged changes or is untracked. Undo removes the text,
  unless the file changed after the promotion; then undo leaves it and says so. Moving to global
  keeps the entry as it is; entries with project-relative `paths` cannot move. The digest also
  offers global scope, without a model call, for a project entry another project holds too (the
  same text, or word sets at least half alike).
- **Private skills.** The review notes a multi-step procedure the user walked the assistant
  through (a release, a deploy). One session only holds it in `digest.json`; later reviews see
  the held skills and name one when a session repeats it. Once two sessions back a skill, the
  digest offers it with its full steps and the sessions it came from. Accepting writes
  `projects/<id>/skills/<name>/SKILL.md` (or `global/skills/`), never into a repository. pi loads
  these directories through `resources_discover`, so a new skill appears from the next
  conversation or `/reload`, and the running prompt never changes. Undo removes it. Held skills
  seen in one session are dropped after 90 days.
- **Moved repositories.** `meta.json` records the root commit. When a new project ID has no
  memory and an old one with the same root commit points at a path that no longer exists, the
  footer says `relink?` and `/mem relink <old-path>` moves the memory over.
- **Headless sessions** (print, json, and sub-agents) get the block but cannot write. Their only
  write is their `sessions.jsonl` line.

## Pilot

`pilot/run.sh [--model <pattern>] [scenario...]` runs each scenario in `pilot/` once through
`pi --mode json` with a fresh git repo and a fresh seeded memory root, then scores which entries
arrived in tool results (`pilot/score.ts`). It checks delivery mechanics, not compliance. The
default model is `omlx/Qwen3.8-27B-oQ4e-mtp`, so the omlx server must be running. The run passes
`--memory-test`, the only way `PI_MEM_TEST_ROOT` is honored. Logs go to `pilot/out/`.

## Commands

| Command | Does |
| --- | --- |
| `/mem` | Counts per scope, the review queue, entries ending within 7 days, unreadable files |
| `/mem list [global\|project]` | Entries with status, end, and renewals |
| `/mem show <slug>` | One entry with its evidence |
| `/mem renew <slug>` | Renew one step now, or ask for a new end if the end is fixed |
| `/mem forget <slug>` | Archive an entry |
| `/mem restore <slug> [version]` | Bring an archived entry back |
| `/mem review` | Review unreviewed sessions with the model, apply what it finds, then show the digest |
| `/mem digest` | Choose what to do with pending entries, changed evidence, held renewals and changes, promotions, skills, and entries ending soon |
| `/mem undo-review` | Reverse the newest review run or digest not yet undone |
| `/mem settings` | Change the settings below in a menu like `/settings` |
| `/mem relink <old-path>` | Move a moved repository's memory to its new project ID |
| `/mem off` / `/mem on` | Stop or resume citations, flags, and counters for this session; it leaves the review and chat search. Entries still apply. |

## Settings

Read only from `~/.pi/agent/settings.json`, never a project's settings. Set only what you want
to differ from the defaults: a key left out follows the built-in default, including when a later
version changes it. `/mem settings` edits them in a menu built from pi's own settings list
(pi has no way for an extension to add a section to `/settings`). Picking a default there removes
the key instead of writing the value. It writes only the `sethlopez/pi-mem` key, under the same lock pi
uses, and in place, so a symlinked settings file stays a symlink. The defaults:

```jsonc
{
  "sethlopez/pi-mem": {
    "scopeBudgetBytes": 4096,
    "footer": "labels",     // "icons": pi-mem: ≡ 3  ⚑ 1  ⧗ 2 instead of pi-mem: 3 sess · 1 flag · 2 pend
    "reminder": { "sessions": 5, "flags": 10, "tokens": 500000 },
    "review": {
      "model": "anthropic/claude-haiku-4-5", // unset: the current model
      "autoMaintain": true,      // renewals, merges, contradictions, drift, trims, reasons; false: they wait in the digest
      "autoAddEntries": false,   // true: entries the review finds are saved active instead of pending
      "tokenBudget": 200000,  // input tokens per run
      "minMessages": 3        // user messages before a session counts and is reviewed
    }
  }
}
```

A review model with a context window under 64K tokens only proposes, whatever `autoMaintain` says.

## Development

```sh
npm run check   # typecheck and tests
```

`test/harness.ts` runs real pi sessions in-process against pi's faux provider, so the end-to-end
tests check the actual requests pi would send: prefix stability across a mid-session
`remember`, and an identical block across reload, resume, and fork.
