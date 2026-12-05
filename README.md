# pi-mem

Private memory for pi, per project and global. It lives under `~/.pi/agent/memory/`, never
inside a repository, and never changes the system prompt in the middle of a conversation.

Phases 1 to 4 of the design plan are built: the store, the snapshot, the `remember`, `forget`,
`restore`, `recall`, `record`, and `flag` tools, the safety checks, the `/memory` commands,
citation-driven renewal, path-scoped delivery through tool results, search over past session
transcripts, and the review queue's bookkeeping. The review itself is the last phase.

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
  The current session and sessions marked `/memory off` are skipped.
- **Review bookkeeping.** Each session appends one line to the project's `sessions.jsonl` at
  start, marked `subagent` when headless. In the TUI, `counters.json` counts sessions with at
  least 3 user messages, flags, and new tokens, updated at `turn_end` under a short lock. The
  footer shows them.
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
| `/memory` | Counts per scope, the review queue, entries ending within 7 days, unreadable files |
| `/memory list [global\|project]` | Entries with status, end, and renewals |
| `/memory show <slug>` | One entry with its evidence |
| `/memory renew <slug>` | Renew one step now, or ask for a new end if the end is fixed |
| `/memory forget <slug>` | Archive an entry |
| `/memory restore <slug> [version]` | Bring an archived entry back |
| `/memory off` / `/memory on` | Stop or resume citations, flags, and counters for this session; it leaves the review and chat search. Entries still apply. |

## Settings

Read only from `~/.pi/agent/settings.json`, never a project's settings:

```json
{ "memory": { "scopeBudgetBytes": 4096 } }
```

## Development

```sh
npm run check   # typecheck and tests
```

`test/harness.ts` runs real pi sessions in-process against pi's faux provider, so the end-to-end
tests check the actual requests pi would send: prefix stability across a mid-session
`remember`, and an identical block across reload, resume, and fork.
