# factory

factory runs one coding task through an implement-and-review loop on the
Claude Agent SDK.

Each round:

1. An implementation agent edits a git worktree to do the task. It never
   commits.
2. factory checks the change set against the task scope. If a file outside
   the scope changed, no check command runs and the step fails. Otherwise the
   static checks from the repo profile run in the worktree, fix commands
   first. If the scope or a check fails, the implementation agent gets one
   free retry in the same round. If the checks pass but the worktree has no
   changes, the run ends with `error` (`implementation made no changes`).
3. A read-only review agent reviews the diff and reports findings. Blocking
   findings go back to the implementation agent in the next round. Nits never
   go back; they are listed in the response.
4. factory decides: approve, start the next round, or stop.

On approval factory commits the worktree to the branch `factory/<task.id>`.
factory runs every git command (add, diff, status, worktree add, commit)
with `-c core.hooksPath=/dev/null`, and the commit also with `--no-verify`,
so no git hook runs, including husky-style hooks in the worktree. These
commands run outside the sandbox, and hook scripts kept in the repo are
files the agent can edit. Before committing, factory checks that the
worktree still matches the diff the static check saw. The run stops with
`blocked`, `max_rounds`, `budget_exceeded` or `error` otherwise.

## Sandboxing

- The implementation agent runs Bash in the Claude Code sandbox with no
  unsandboxed escape. Sandboxed Bash runs without asking. Writes are limited
  to the worktree plus whatever default write set the Claude Code sandbox
  allows (not yet verified). Anything else that would ask for permission is
  denied.
- Network access is not granted to the sandbox; with no permission callback
  an unlisted host is expected to be denied. Managed settings can still
  allow domains. Not yet verified with a live run. Expect `npm install` or
  tests that need the network to fail inside the agent, and put dependency
  installs in the profile's `setup`.
- The review agent runs Bash in the same sandbox, and every command that
  needs approval goes through factory's permission check: read-only git
  commands, the commands the implementation agent listed in `testsRun`, and
  the profile's check commands. Claude Code approves commands it classifies
  as read-only without asking factory, and `Read` can read outside the
  worktree. factory compares `git status` and the diff before and after the
  review and ends the run with `error` if they changed.
- Setup, fix and check commands run unsandboxed in the worktree. Fix and
  check commands run only when every changed file git sees is inside the
  task scope, but an in-scope change to a file a check executes still runs.

### Accepted risk

Agents can edit gitignored files, such as package code in `node_modules`
outside `node_modules/.bin`. The scope check and the three worktree guards
(the diff before the review, `git status` and the diff after it, the diff
before the commit) see only what git shows, so they miss these edits.
Setup, fix and check commands run outside the sandbox and may load that
code. This risk is accepted, not guarded.

## Setup

```sh
npm ci
npm run build
```

`npm run check` runs the type check, lint and tests.

## Repo profiles

Each target repo keeps its profile in `.factory.json` at the repo root, in
the user's checkout. factory's own profile is the `.factory.json` at
factory's root.

```json
{
  "setup": ["npm ci"],
  "checks": [
    {"name": "typecheck", "command": "npx tsc --noEmit"},
    {"name": "lint", "command": "npx gts lint", "fix": "npx gts fix"},
    {"name": "eslint", "command": "npx eslint src test", "when": ["src/**"]}
  ]
}
```

- Only `setup` and `checks` are allowed; any other key makes the profile
  invalid.
- A run reads `.factory.json` at the real path of the repository root
  (`<root>/.factory.json`, symlinks resolved) from disk, as the checkout
  has it, at setup and again on every resume. It never reads the copy in
  the run's worktree. A missing file fails the run with
  `No repo profile: <root>/.factory.json not found`, an invalid one with
  `Invalid repo profile <path>: <issues>`.
- `repo.path` must be the root of the git work tree (the same real path as
  `git rev-parse --show-toplevel`). Otherwise the run fails with
  `repo.path must be the repository root (<toplevel>)`. A path that does
  not exist fails with an `ENOENT` error naming it. This holds for
  `factory run`, `start_pipeline` and every resume.
- `repo.path` must not be a factory worktree: a repository root that is
  `<FACTORY_HOME>/work` or anything under it (real paths compared) fails
  with `repo.path is a factory worktree; use the main checkout (<main>)`,
  where `<main>` is the checkout the worktree belongs to (left out when git
  cannot tell). An agent can write a `.factory.json` in its worktree, and
  setup runs outside the sandbox, so a profile is never read from there.
  Your own `git worktree` checkouts elsewhere are accepted.
- `setup` runs once in a new worktree, before the first agent call.
- Checks are static: type checks, linters, formatters. The review agent
  reruns the tests the implementation agent ran.
- `checks` may be empty. The static check step then runs only the scope
  check, and the run goes from implementation straight to review; the
  review agent is the only gate.
- `fix` runs before `command`. `when` limits a check to change sets that
  touch a matching file. `timeoutMs` defaults to 300000. `env` adds
  environment variables.
- Checks also get `FACTORY_WORKTREE`, `FACTORY_BASE_REF` (the commit the
  branch started from), `FACTORY_ROUND` and `FACTORY_CHANGED_FILES` (a file
  with one changed path per line).
- A task's own `checks`, when not empty, replace the profile's checks.
- Keep check output such as `.eslintcache` or `tsbuildinfo` gitignored. A
  check that writes a file git does not ignore changes the worktree, and the
  worktree guards then fire on every run.

### Profile protection

Setup, fix and check commands run unsandboxed, so the agents must never
change the profile that lists them. The scope check treats the root
`.factory.json`, any case or Unicode-fold variant of that name, and
anything under a `.factory.json/` directory as out of scope, whatever the
task's `include` globs say. Adding, changing, deleting or renaming such a
file fails the scope check like any out-of-scope file, so no fix or check
command runs and it is never committed. A `.factory.json` in a subfolder
is an ordinary file.

## Request file

```json
{
  "task": {
    "id": "add-greeting",
    "title": "Add a greeting",
    "goal": "Add a hello() function to src/greet.ts that returns 'hello'.",
    "acceptanceCriteria": [
      "hello() returns 'hello'",
      "a test covers hello()"
    ],
    "scope": {"include": ["src/**", "test/**"], "exclude": ["src/generated/**"]},
    "context": "Optional notes for both agents."
  },
  "repo": {"path": "/Users/me/Src/myrepo", "baseRef": "main"},
  "limits": {"maxRounds": 3, "maxBudgetUsd": 10},
  "models": {
    "implementation": {"model": "claude-opus-5-5", "effort": "high"},
    "review": {"model": "claude-opus-5-5", "effort": "xhigh"}
  }
}
```

`limits.maxRounds` is 1, 2 or 3. `maxBudgetUsd` and `models` are optional;
the models above are the defaults. The branch `factory/<task.id>` must not
exist yet in the repo.

At setup factory resolves `repo.baseRef` to a commit and keeps it for the
whole run. The worktree branches from that commit, and every diff uses it,
so moving `main` during a run changes nothing. An unknown ref ends the run
with `error`: `Base ref <baseRef> not found`. A repo path that is not a git
repo reports git's own error instead.

## Commands

```sh
factory run request.json
factory run request.json --run-id 20261203T120000-1a2b3c
factory resume 20261203T120000-1a2b3c
factory wait 20261203T120000-1a2b3c
factory wait 20261203T120000-1a2b3c --interval 1000
factory serve-mcp
```

`factory run` makes a new run ID, or takes the one given with `--run-id`.
A given ID must have the run ID form (UTC time plus 6 hex digits), else the
run fails with `Error: Invalid run ID <runId>`. A run ID that already has a
`state.json` or `response.json` fails with `Error: Run <runId> already
exists`. `repo.path` must be absolute; `factory run` and `factory resume`
refuse a relative one with `Error: repo.path must be absolute`, because a
resume started from another directory would resolve it differently.
`factory serve-mcp` starts the MCP server (see below).

`factory wait <runId>` blocks until the run is no longer `running`, then
prints its status (the same JSON as `pipeline_status`) and exits 0. It
checks every 5 seconds, or every `--interval` milliseconds. On each check it
also sends the SIGKILL follow-up described under [Cancel](#cancel), so a
cancelled run that ignores SIGTERM cannot keep it waiting. It has no
timeout. An unknown or malformed run ID prints `Error: Run <runId> not
found` and exits 1.

Without a linked `bin`, use `npm start -- run request.json`. npm runs the
script from the package root, so a relative request path and the
`FACTORY_HOME` fallback resolve there.

`factory run` and `factory resume` print the `PipelineResponse` as JSON. The exit code is 0 when
the outcome is `approved`, 1 for any other outcome or an error, and 2 for bad
arguments. A run that fails during setup (no profile, base ref not found,
branch exists, setup command failed) still prints a JSON response with
outcome `error` and an `error` field. A thrown error, such as a bad request
file or an unknown run id, prints `Error: <message>` instead of JSON.

`factory resume <runId>` continues a run from the step where it stopped. A
finished run prints its saved response. When the run is not done and has a
`response.json` (for example after an `error` outcome), resume moves it to
`runs/<runId>/history/response-<n>.json` before it continues, so a resumed
run has no stale result while it runs. A run that failed during setup (no
profile, base ref not found, branch exists, setup command failed) cannot be
resumed. When the implementation call ends with an SDK result error, or
the stream ends with no result message (`no_result`), and the run has no
session id yet, factory keeps the call's session id and resume continues
that session. A thrown error, such as a process or network failure, keeps
no session id, even if the stream had reported one, so resume starts a
fresh session.

When the branch already exists, the run fails with:

```text
Branch factory/<task.id> already exists. Remove its worktree (git -C <repo> worktree remove --force <path>), then delete the branch (git -C <repo> branch -D factory/<task.id>), or use a new task id.
```

A failed setup command leaves the worktree and branch in place, so a new run
with the same task id fails this way. Remove the worktree, then the branch:

```sh
git -C <repo> worktree remove --force <factoryHome>/work/<runId>
git -C <repo> branch -D factory/<task.id>
```

Or start a new run with a new task id.

When the guard reports `review agent modified the worktree` or `worktree
changed since the static check`, the run cannot finish: resume stops at a
worktree guard. After `review agent modified the worktree`, resume stops at
the pre-review guard with `worktree changed since the static check`. The
exception: if the review's cost reached `maxBudgetUsd`, resume ends as
`budget_exceeded` before the guard. Remove
the run's worktree and branch with the commands above, then start a new run,
or use a new task id.

## Where things go

The factory root is `FACTORY_HOME`, or the current directory when it is not
set.

- `runs/<runId>/request.json` is the request the run started from.
- `runs/<runId>/state.json` is the run state, saved after every step.
- `runs/<runId>/response.json` is the final response.
- `runs/<runId>/pid` is the run lock, present while a process runs the run.
- `runs/<runId>/spawned.json` (`{"pid", "processStart", "at"}`) is written
  by the MCP server right after it starts a `factory run` or
  `factory resume` process, so the run counts as running before that
  process takes its lock.
- `runs/<runId>/log.txt` holds the output of a run started through the MCP
  server.
- `runs/<runId>/cancelled.json` (`{"at": <ISO time>}`) is written by
  `cancel_pipeline`.
- `runs/<runId>/history/response-<n>.json` holds earlier responses, moved
  there on resume.
- `work/<runId>` is the git worktree for the run, on branch
  `factory/<task.id>`.

Keep `FACTORY_HOME` on a local filesystem: the run lock is made with a
hard link, which some network filesystems do not support.

`runs/` and `work/` are git-ignored. factory does not remove worktrees,
including those of runs started through the MCP server; use the
`git worktree remove` and `git branch -D` commands above in the target repo
when done.

## Run lock

`factory run` and `factory resume` take a lock on the run before doing
anything: `runs/<runId>/pid` holds the process ID, the run ID and the
process start time. The lock counts as live only while that process exists
and still has the same start time, so a reused process ID is treated as
stale and its file is replaced. While a live lock exists, `factory resume`
for the same run fails with `Error: Run <runId> is already running`.
`factory run --run-id` on an existing run fails with `Error: Run <runId>
already exists`, or with `Error: Run <runId> is already running` while the
first run is still in setup and has no `state.json` yet.

The lock is removed when the process exits. On SIGTERM or SIGINT the
process kills the setup, fix and check commands it started, removes the
lock and exits with code 130. Nothing writes `state.json` or `response.json`
then, so the run stays at its last saved step and can be resumed.

## MCP server

`factory serve-mcp` runs an MCP server on stdio, so a Claude Code session
can start runs, check on them, read their results and stop them without
waiting on one long shell command. The server never runs the loop itself:
each run is a detached `factory run` or `factory resume` process, so it keeps
going after the session closes, and any later session can check on it. The
server keeps no run state in memory; every answer comes from the run files
and process checks.

Build factory first (`npm run build`), then register the server once for
all your projects (see [Claude Code skills](#claude-code-skills)), or add
an entry to one repo's `.mcp.json`:

```json
{
  "mcpServers": {
    "factory": {
      "command": "node",
      "args": ["/abs/path/factory/build/src/cli.js", "serve-mcp"],
      "env": {"FACTORY_HOME": "/abs/path/factory"}
    }
  }
}
```

Every session that uses the same `FACTORY_HOME` sees the same runs.

### Tools

Errors come back as MCP tool errors with a plain message.

- `start_pipeline({request})` returns `{runId, branch, worktreePath,
  waitCommand}`.
  `request` is a request as in [Request file](#request-file). The server
  checks it against the request schema (the error lists the problems),
  refuses a relative `repo.path` with `repo.path must be absolute`, checks
  the run cap, makes a run ID, writes `runs/<runId>/request.json` and starts
  `factory run <request.json> --run-id <runId>` with its output appended to
  `runs/<runId>/log.txt`. `branch` is `factory/<task.id>` and
  `worktreePath` is `<FACTORY_HOME>/work/<runId>`. Setup errors (no
  profile, invalid profile, not the repo root, a factory worktree, branch
  exists, unknown base ref) are not checked here; they show
  up through `pipeline_status` and `pipeline_result`. The output also has
  `waitCommand` (see below).
- `pipeline_status({runId})` returns `{runId, status, step?, round?,
  spentUsd?, outcome?, error?, openFindings, nits, resumable, logTail?}`.
  `openFindings` lists the open blocking findings and `nits` is a count.
  `status` is decided in this order:
  1. `running`: the run lock is live, or the process the server started
     (`spawned.json`) is still alive with the same start time. `step` is
     the step from `state.json`, or `starting` before it exists.
  2. `finished`: `response.json` exists. `outcome` and `error` come from
     it. `resumable` is true when `state.json` exists and is not `done`.
  3. `cancelled` or `stopped`: `state.json` exists and is not `done`, and
     no run process is alive. `cancelled` when `cancelled.json` is newer
     than `state.json`, else `stopped` (the process died or was killed
     without `cancel_pipeline`). Both are resumable.
  4. `failed_to_start`: the run folder has no `state.json` or
     `response.json`. Not resumable. `logTail` holds the last 20 lines of
     `log.txt` when it exists.

  An unknown run ID is the error `Run <runId> not found`.
- `pipeline_result({runId})` returns the `PipelineResponse` from
  `response.json`. A run that is `running`, `stopped` or `cancelled`, or
  has no `response.json`, is the error `Run <runId> has not finished`.
- `cancel_pipeline({runId})` returns `{runId, cancelled: true}`. See
  [Cancel](#cancel). A run with no live lock and no live spawned process
  is the error `Run <runId> is not running`.
- `resume_pipeline({runId})` returns `{runId, waitCommand}`. A running run is the
  error `Run <runId> is already running`. A run that is done, or has no
  `state.json` (it failed during setup), is the error
  `Run <runId> cannot be resumed (<status>)`. The run cap applies. Then it
  moves an existing `response.json` to `history/response-<n>.json` and
  starts `factory resume <runId>` detached, with its output appended to
  `log.txt`.
- `list_runs({limit?})` returns runs newest first, `limit` 1 to 100,
  default 20. Each entry is `{runId, taskId?, title?, status, step?,
  outcome?}`; the task fields come from `request.json`, or from
  `state.json` for runs made before `request.json` existed.
- `get_repo_profile({repoPath})` returns `{path, exists, profile?,
  error?}`. `repoPath` must be absolute (`repoPath must be absolute`) and
  the root of a git work tree and not a factory worktree (the same errors
  as `repo.path` above, which also say `repo.path`; a path that does not
  exist fails with an `ENOENT` error naming it). `path` is `.factory.json`
  at the real path of the repository root, symlinks resolved. `profile` is there when the file
  is valid; when it exists but is invalid, `exists` is true and `error`
  lists the problems.
- `save_repo_profile({repoPath, profile})` returns `{path}`. It checks
  `repoPath` the same way and `profile` against the profile schema (its
  input schema), then writes `.factory.json` at the real repository root atomically as
  2-space JSON with a trailing newline, replacing any file there. An
  invalid profile writes nothing. It never commits and never runs a git
  command that changes the repo.

`waitCommand` is the full shell command that waits for the run, in the
form `FACTORY_HOME='<home>' '<node>' '<factory>/build/src/cli.js' wait
<runId>`. Run it as given, for example as a background shell task; it
ends when the run stops and prints the run's status (see `factory wait`
under [Commands](#commands)). When it exits non-zero, ask
`pipeline_status`: the run may still be going.

### Run cap

`FACTORY_MAX_RUNS` caps the runs that have started or are starting: runs
with a live lock, or whose process the server started (`spawned.json`) is
still alive. The default is 20; a value that is not a positive integer
falls back to 20. Set it in the `env` of the `.mcp.json` entry.
`start_pipeline` and `resume_pipeline` refuse a run at the cap with
`Too many runs (<n> running, cap <cap>)`; nothing is queued. One server
handles its starts one at a time, so parallel calls in one session stay
within the cap; starts from separate servers in the same instant can still
slip past it. Runs started with `factory run` by hand count toward the cap
only when they use the same `FACTORY_HOME`, and are not limited by it.

### Cancel

`cancel_pipeline` stops the run now, like a crash. It writes
`runs/<runId>/cancelled.json` and sends SIGTERM to the run's process group,
then returns without waiting. The run process kills its setup, fix and
check commands, removes its lock and exits with code 130. For runs started
by the MCP server the agent process gets the SIGTERM directly; for runs
started by hand the SDK stops its agent process when the CLI exits. A run
that has not taken its lock yet is signalled through the process recorded
in `spawned.json`. If a later `pipeline_status` or `cancel_pipeline` call
finds the run still alive more than 10 seconds after `cancelled.json` was
written, it sends SIGKILL to the group.

- The run keeps its last saved step and shows as `cancelled`. Resume it
  with `resume_pipeline` or `factory resume <runId>`.
- The cost of the agent call that was interrupted is not counted, because
  the SDK reports cost only in its final result message.
- A run cancelled during implementation before its first session ID was
  saved resumes in a fresh session on a partly edited worktree.
- A run cancelled during setup (before `state.json` exists) cannot be
  resumed and shows as `failed_to_start`. It can leave the branch and a
  worktree behind; remove them with the commands under
  [Commands](#commands), or start a new run with a new task id.

## Agent sessions

Every agent call is a saved Claude Code session. The session ids are in the
response: `rounds[].implementation.sessionId`,
`rounds[].staticRetry.implementation.sessionId` and
`rounds[].review.sessionId`. To open one, run Claude Code from the run's
worktree:

```sh
cd work/<runId>
claude --resume <sessionId>
```

## Claude Code skills

Two Claude Code skills in `skills/` drive factory from any Claude Code
session, in any repo:

- `/factory-implement <request>` turns a plain request into a factory task
  for the session's repo (the git root, on the current branch). It drafts
  a `.factory.json` when the repo has none, from the repo's build files and
  with static checks only, shows the task and the profile's setup and
  check commands every time (marked "(existing, unchanged)" when it did not
  draft them) and notes uncommitted changes the run will not include, and
  starts the run only after you say yes. It refuses to start from a
  factory worktree and names the main checkout to use instead. It then runs the `waitCommand` in the
  background, hands the prompt back, and reports the outcome, findings,
  branch, worktree and agent sessions when the run ends. A saved
  `.factory.json` is left uncommitted.
- `/factory-runs` lists runs; `/factory-runs <runId>` shows one;
  `/factory-runs cancel <runId>` and `/factory-runs resume <runId>` ask
  before they act. Cleanup is shown as the `git worktree remove` and
  `git branch -D` commands under [Commands](#commands), never run.

Setup, with `<factory>` the absolute path of this checkout:

```sh
cd <factory>
npm ci
npm run build
claude mcp add --scope user factory -e FACTORY_HOME=<factory> -- node <factory>/build/src/cli.js serve-mcp
ln -s <factory>/skills/factory-implement ~/.claude/skills/factory-implement
ln -s <factory>/skills/factory-runs ~/.claude/skills/factory-runs
```

The skills call the tools as `mcp__factory__<tool>` and hold no paths into
factory; the `waitCommand` the server returns supplies them. Rebuild after
pulling factory changes.
