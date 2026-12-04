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
   free retry in the same round. When the repo profile has `tests` and the
   static checks and the scope check pass, the test gate runs next (see
   [Tests](#tests)); a failed gate counts as a failed check. If the checks
   pass but the worktree has no changes, the run ends with `error`
   (`implementation made no changes`).
3. A read-only review agent reviews the diff and reports findings. Blocking
   findings go back to the implementation agent in the next round. Nits never
   go back; they are listed in the response.
4. factory decides: approve, start the next round, or stop. A run that
   makes no progress stops: when two check attempts in a row fail the same
   checks with the same changes (in practice a round's first check and its
   static retry), the run ends `blocked` with `error`
   `No progress: the last two check attempts failed the same checks with the same changes`.

On approval factory commits the worktree to the branch `factory/<task.id>`.
factory runs every git command (add, diff, status, worktree add, commit)
with `-c core.hooksPath=/dev/null`, and the commit also with `--no-verify`,
so no git hook runs, including husky-style hooks in the worktree. These
commands run outside the sandbox, and hook scripts kept in the repo are
files the agent can edit. Before committing, factory checks that the
worktree still matches the diff the static check saw. The run stops with
`blocked`, `budget_exceeded` or `error` otherwise.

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
- The test command from the profile's `tests` runs unsandboxed in the
  worktree, for the gate and for the implementation agent's `run_tests`
  calls. The agent only names suites; factory validates them before
  filling the command.

### Accepted risk

Agents can edit gitignored files, such as package code in `node_modules`
outside `node_modules/.bin`. The scope check and the three worktree guards
(the diff before the review, `git status` and the diff after it, the diff
before the commit) see only what git shows, so they miss these edits.
Setup, fix and check commands run outside the sandbox and may load that
code. This risk is accepted, not guarded.

A test command that runs on the host (for example `npm test`) runs code the
implementation agent wrote, outside the sandbox: through `run_tests` while
the agent works, and through the test gate. The command comes only from the
protected profile, so each repo opts in by adding `tests` to its
`.factory.json`. A command that runs the tests in a container (as the Odoo
example below does) keeps that code in the container. This risk is
accepted, not guarded.

A caller skill (see [Caller prompt and skills](#caller-prompt-and-skills))
may set only `name`, `description`, `license`, `version`, `argument-hint`
and `when_to_use` in its SKILL.md frontmatter; factory refuses any other
key before the run starts, because keys such as `allowed-tools`,
`context`, `agent` or `hooks` could approve `Edit` or `Write` outside the
worktree, run hooks, or start forked subagents. Scripts a skill ships run through Bash in the
implementation agent's sandbox, which keeps their writes to the worktree
plus the sandbox's default write set. This risk is accepted, not guarded.

## Subagents

The implementation agent can hand parts of its task to subagents through
the `Agent` tool. It has one subagent type, `factory-worker`, and nothing
else:

- `factory-worker`'s prompt is factory's worker rules: work in this git
  worktree, inside the task scope the parent names; never create, change
  or delete `.factory.json` at the repository root; never commit, push or
  change branches; finish with a short report of the files changed. The
  caller's system prompt comes last, when the request has one. The
  subagent uses the implementation agent's model and tools, caller skills
  included, but not `Agent` and not `run_tests`.
- The implementation agent's prompt says when to delegate: an independent,
  well-defined part (separate files or modules, or a broad read-only
  search) goes to a `factory-worker`; small or tightly coupled work it does
  itself. Two running subagents never get overlapping files, it checks a
  subagent's changes before it reports, and it owns the final response.
- Only the implementation agent itself runs tests. A test run snapshots
  and restores the whole worktree, so a run alongside a subagent would
  undo that subagent's edits. Two things keep them apart: the CLI never
  runs `run_tests` alongside another tool call (it is not marked
  read-only, so it is not concurrency-safe), and background tasks are
  off, so an `Agent` call returns only when its subagent is done. On top
  of that, the prompt tells the agent never to call `run_tests` in the
  same turn as starting subagents or while one is running, and to run
  the tests once over the combined change after the workers finish.
- No built-in agent types (`general-purpose`, `Explore`, `Plan` and the
  rest are turned off), no forks (`Agent(fork)` is disallowed), no nesting
  (a `factory-worker` has no `Agent` tool and the spawn depth is capped
  at 1), foreground only (background
  tasks are turned off, so the call's result never arrives while a subagent
  is still editing), and at most 3 subagents at once.
- Subagents edit the same worktree, in the same sandbox, with the same
  `acceptEdits` permission mode as the implementation agent.
- Their cost is part of the implementation call's cost and counts toward
  `maxBudgetUsd`.
- MCP servers are not discovered from the caller's skills folder or
  elsewhere (`strictMcpConfig`); the only MCP tool is factory's own
  `run_tests`, when the profile has `tests`.
- factory counts, per implementation call, the `factory-worker`
  subagents that finished without an error (a denied, refused or failed
  `Agent` call is not counted). The count is in the round as
  `implementation.subagents` (and `staticRetry.implementation.subagents`),
  present only when above 0, and the run's total over the finished
  implementation calls is `subagents` in `pipeline_status`.
- The review agent has none of this: no `Agent`, no `Skill`, no caller
  prompt and no caller skills. It also runs with `strictMcpConfig`, so no
  MCP servers (such as claude.ai connectors) load into a review.

Live-verified on 2026-12-04 (run 20261204T225140-ec6464): the agent
started only `factory-worker`; the worker's Bash ran in the sandbox; the
worker had no `run_tests`; the worker's cost was in the call's cost; the
caller prompt reached both the main agent and the worker; and the
reviewer was untouched. Not yet seen live: a worker using `Edit` or
`Write` (it used Bash), and an attempted fork.

Known: a `factory-worker` sees the Claude Code CLI's bundled skills next
to the caller skills. The SDK's agent definition has no filter for this
(its `skills` field only preloads skills), so factory cannot turn them
off.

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

- Only `setup`, `checks` and `tests` are allowed; any other key makes the
  profile invalid. `tests` is described under [Tests](#tests).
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
  environment variables. A command that runs past its timeout gets SIGTERM
  on its process group, up to 30 seconds to exit, then SIGKILL; it is
  reported with exit code 124 and `timed out after <ms>ms`.
- Checks also get `FACTORY_WORKTREE`, `FACTORY_BASE_REF` (the commit the
  branch started from), `FACTORY_ROUND` and `FACTORY_CHANGED_FILES` (a file
  with one changed path per line).
- A task's own `checks`, when not empty, replace the profile's checks.
- Keep check output such as `.eslintcache` or `tsbuildinfo` gitignored. A
  check that writes a file git does not ignore changes the worktree, and the
  worktree guards then fire on every run.

### Tests

`tests` in the profile says how the repo's tests run. It is the only source
of a test command: a task names suites, never a command. A repo without
`tests` has no test gate and no `run_tests` tool.

```json
{
  "checks": [],
  "tests": {
    "command": "<goopter_odoo_docker>/run-worktree-tests.sh --addons-dir \"$FACTORY_WORKTREE\" --slot \"$FACTORY_RUN_SLOT\" --modules <modules> --tags '{suites}'",
    "suitePattern": "^@[a-z0-9_]+/[A-Za-z0-9_./-]+$",
    "item": "web:WebSuite.test_unit_desktop[{suite}]"
  }
}
```

This is the Odoo example: Hoot suites run in an isolated Docker stack per
run, named by `FACTORY_RUN_SLOT`. Replace `<goopter_odoo_docker>` and
`<modules>` with the runner's path and the modules to install.

- `command` must contain `{suites}` exactly once. factory puts the filled
  suites there.
- `suitePattern` is a regular expression every suite must fully match. It
  must compile.
- `item` is how one suite is written in the slot, with `{suite}` as its
  placeholder. Default `{suite}`.
- `join` joins the filled items. Default `,`.
- `timeoutMs` defaults to 900000 (15 minutes). It must be a positive
  integer of at most 2147423647.
- `env` adds environment variables.

Every suite, from the task or the agent, must match `suitePattern`, use
only the characters `A-Za-z0-9_@./:=+-`, not start with `-`, and be at
most 200 characters long; a run of the command takes 1 to 20 suites.
Anything else is refused with the reason.

A task lists the suites the gate runs in `task.tests.suites` (see
[Request file](#request-file)). A task with `tests` in a repo whose profile
has none fails at setup with
`Task has tests but the repo profile has no tests command`. The task's
suites are validated at setup and again on resume; an invalid one ends the
run with `error` `Task tests: <reason>` before any agent runs.

**The gate.** The check step runs fix commands, collects the change set,
runs the static checks and the scope check, and only if all of them pass,
the test command once, named `tests`. The gated suites are the task's
suites plus the suites the implementation agent lists in `testSuites` (each
with its test file), without duplicates. An agent suite is gated only if
its file is in the run's change set and inside the task scope; a dropped
suite is listed at the top of the gate's output as
`Not gated: <suite> (<file> not changed in scope)`. The agent lists at most
20 suites in `testSuites`. With no gated suites the gate is skipped and the
step has no `tests` outcome. The gate is also skipped when the
implementation agent reported `blocked` or the change set is empty. The
gate's output, notes included, is capped at its last 200 lines. Any non-zero exit,
timeout or invalid suite fails the gate, which then goes back to the
implementation agent in `failedChecks` like a failed static check (on the
retry after review, the run goes to the decision like any failed check).
The `tests` outcome is in the step's outcomes, with the filled command (or
the template, when a suite is invalid and nothing ran),
and the reviewer sees it with the other check outcomes.

A test command must not change the worktree. factory snapshots the
worktree before the command and restores it afterwards (untracked files
and nested git repositories the command created are removed; gitignored
files are left alone). If the command changed anything, the gate fails
with `Test command changed the worktree:` followed by the paths. While a
gate or `run_tests` command runs, the snapshot is saved in `state.json`
as `testSnapshot`; if the process stops before the restore, `factory
resume` restores the worktree to it before going on.

**Environment.** The test command gets everything a check gets
(`FACTORY_WORKTREE`, `FACTORY_BASE_REF`, `FACTORY_ROUND`, and for the gate
`FACTORY_CHANGED_FILES`), plus `FACTORY_RUN_ID` and `FACTORY_RUN_SLOT`:
`factory_` and the run ID lowercased, with every character outside
`a-z0-9_` turned into `_` (for example `factory_20261204t182457_b95c82`).
It is usable as a Compose project name and a database name. These
`FACTORY_*` variables win over the same names in `env`.

**`run_tests`.** When the profile has `tests`, the implementation agent
gets a `run_tests` tool that takes `{suites}` (1 to 20, validated as
above), fills the command and runs it outside the sandbox in the worktree
with the same environment, minus `FACTORY_CHANGED_FILES`. It returns
`{exitCode, passed, outputTail, durationMs}`; a refused input returns the
reason as a tool error.

- The tool is always loaded into the agent's prompt, never deferred
  behind tool search.
- Only the implementation agent has the tool; `factory-worker` subagents
  do not (see [Subagents](#subagents)). The agent does not run tests while
  a subagent is running, because the restore below would undo the
  subagent's edits.
- One test run at a time per factory run; a call made while another is
  running is refused with `A test run is already in progress` and does not
  count toward the limit.
- At most 10 calls per implementation call (the retry after a failed check
  in the same round is a second call); the 11th returns
  `Test run limit reached for this round`. Refused calls do not count.
- The tool call may last the test `timeoutMs` plus 60000 ms.
- If the command changed the worktree, factory restores it and the output
  starts with `Test command changed the worktree (reverted): <paths>`.
  After every call the index is unstaged again (`git reset -q`), so the
  worktree is back to its state before the run.
- Each call is saved to `state.json` as it finishes and ends up in the
  round as `agentTestRuns` (or in `staticRetry.agentTestRuns`): suites,
  exit code, duration, the files changed at that moment, output tail and
  time. The results go to the implementation agent only. They never count
  toward approval and the reviewer does not see them.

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
    "context": "Optional notes for both agents.",
    "tests": {"suites": ["test/greet.test.ts"]}
  },
  "repo": {"path": "/Users/me/Src/myrepo", "baseRef": "main"},
  "limits": {"maxBudgetUsd": 10},
  "models": {
    "implementation": {"model": "claude-opus-5-5", "effort": "high"},
    "review": {"model": "claude-opus-5-5", "effort": "xhigh"}
  },
  "implementation": {
    "systemPromptFile": "/Users/me/conventions/prompt.md",
    "skillsDir": "/Users/me/conventions/skills"
  }
}
```

`task.tests` is optional and needs `tests` in the repo profile (see
[Tests](#tests)). A run has no round limit: it goes on round after round
until it is approved, blocked, errors, or spends `maxBudgetUsd`. Without
`maxBudgetUsd` it stops only at approval, blocked (including the
no-progress stop above) or error. Older runs
may show the outcome `max_rounds` from the round cap factory used to
have. factory itself (the CLI, and the MCP server once a request reaches
it) accepts `limits.maxRounds` and ignores it, but the published
`start_pipeline` schema no longer lists it, so a strict client that
validates against that schema refuses a request that still sends it. `maxBudgetUsd` and `models` are optional;
the models above are the defaults. The branch `factory/<task.id>` must not
exist yet in the repo.

`implementation` is optional; see
[Caller prompt and skills](#caller-prompt-and-skills).

At setup factory resolves `repo.baseRef` to a commit and keeps it for the
whole run. The worktree branches from that commit, and every diff uses it,
so moving `main` during a run changes nothing. An unknown ref ends the run
with `error`: `Base ref <baseRef> not found`. A repo path that is not a git
repo reports git's own error instead.

### Caller prompt and skills

`implementation.systemPromptFile` and `implementation.skillsDir` give the
implementation agent and its `factory-worker` subagents your own system
prompt and skills. Either key may be left out. The reviewer never gets them.

- Both must be absolute paths.
- The system-prompt file must be a file (symlinks are followed), at most
  64 KB (65536 bytes), valid UTF-8 and not empty after trimming. Its text
  is added after factory's own rules, never instead of them, for the
  implementation agent and for every `factory-worker`.
- The skills folder holds one folder per skill, `<name>/SKILL.md`. Each
  `<name>` is lowercase letters, digits and hyphens, not starting with a
  hyphen, at most 64 characters, and the SKILL.md frontmatter `name` must
  equal it. A leading byte order mark in SKILL.md is ignored, and an empty
  `name:` counts as missing. The frontmatter's top-level keys must each be
  one of `name`, `description`, `license`, `version`, `argument-hint` and `when_to_use` (exact, case-sensitive); indented
  continuation lines, blank lines and `#` comments are fine, and anything
  else (another key, a `{...}` flow mapping, a `? ` key, a list item) is
  refused. `\r\n`, `\r` and `\n` all end a line, and a frontmatter with
  U+0085, U+2028 or U+2029 is refused. Hidden entries (names starting with `.`) and
  files directly in the skills folder are ignored; every other subfolder
  must be a valid skill. Each skill folder is copied whole, hidden files
  included, and the agent can read every copied file. A plugin root (a
  folder that holds `skills/`) is usually refused with
  `implementation.skillsDir: skills has no SKILL.md` (or
  `<first folder> has no SKILL.md`); pass its `skills/` folder.
- A symlink inside a skill folder is followed only when its real path
  stays inside that skill's folder; one that leads outside is refused. The
  skill folders together may hold at most 10485760 bytes (10 MB).
- The skills load as a plugin named `caller`, so each is named
  `caller:<name>`. Only those skills are enabled, and the agent gets the
  `Skill` tool only when the run has them.
- `start_pipeline` and `factory run` check both paths before they make a
  run folder, and setup checks them again. Setup checks the repo, the base
  ref and the branch first, so a run that fails those checks leaves no
  `caller/` folder; it then checks the caller files before it writes
  anything and copies them into `runs/<runId>/caller/` before the worktree
  is made. The copy is atomic: it is written to a temporary folder and
  renamed into place, so a failed copy leaves no `caller/` folder. A
  `caller/` folder left by an earlier attempt that has no `state.json` is
  removed first; next to a `state.json` it is kept and the run ends with
  `error` `Run copy exists: <path>`. The copy also lists its skills in
  `caller/skills.json`. Every implementation call, resumed ones included,
  reads only those copies, so editing or deleting the originals after the
  run started changes nothing. A resume ends the run with `error`
  `Run copy missing: <path>` when the prompt copy is missing, when a skill
  listed in `skills.json` has no folder in the copy, or when
  `skills/<name>/SKILL.md` is missing for any skill in the run's copy. A
  copy made before `skills.json` existed loads the skill folders present.

The checks refuse a request with one of these errors (`<p>` is the path as
given, `<name>` the skill folder):

- `implementation.systemPromptFile must be absolute`
- `implementation.systemPromptFile not found: <p>`
- `implementation.systemPromptFile is not a file: <p>`
- `implementation.systemPromptFile is larger than 65536 bytes`
- `implementation.systemPromptFile is empty`
- `implementation.systemPromptFile is not valid UTF-8`
- `implementation.skillsDir must be absolute`
- `implementation.skillsDir not found: <p>`
- `implementation.skillsDir is not a directory: <p>`
- `implementation.skillsDir has no skills (expected <name>/SKILL.md folders)`
- `implementation.skillsDir: <name> is not a valid skill name (lowercase letters, digits and hyphens, at most 64 characters)`
- `implementation.skillsDir: <name> has no SKILL.md`
- `implementation.skillsDir: <name>/SKILL.md frontmatter name is <found>, expected <name>`
  (`<found>` is `missing` when the frontmatter has no `name` or an empty one)
- `implementation.skillsDir: <name>/SKILL.md sets <key>, which factory does not allow`
  (`<key>` is the first top-level key not in the allowed list, or the
  whole line when it is not a `key: value` line)
- `implementation.skillsDir: <name>/SKILL.md has an unsupported line break`
  (U+0085, U+2028 or U+2029 in the frontmatter)
- `implementation.skillsDir: <name> links outside its folder: <entry>`
  (`<entry>` is the link's path relative to the skill folder)
- `implementation.skillsDir is larger than 10485760 bytes`
- `implementation.skillsDir: <name> could not be copied: <code>` (from the
  checks when an entry cannot be read, or at setup when the copy fails)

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
`factory run` also refuses a request whose caller files fail the checks
under [Caller prompt and skills](#caller-prompt-and-skills), with
`Error: <reason>`, before it makes a run folder.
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
branch exists, a caller-file error from
[Caller prompt and skills](#caller-prompt-and-skills), setup command
failed) still prints a JSON response with outcome `error` and an `error`
field. A thrown error, such as a bad request
file or an unknown run id, prints `Error: <message>` instead of JSON.

`factory resume <runId>` continues a run from the step where it stopped. A
finished run prints its saved response. A resume whose copy of a caller
file is missing ends the run with `error` `Run copy missing: <path>`. When
the run is not done and has a
`response.json` (for example after an `error` outcome), resume moves it to
`runs/<runId>/history/response-<n>.json` before it continues, so a resumed
run has no stale result while it runs. A run that failed during setup (no
profile, base ref not found, branch exists, a caller-file error, setup
command failed) cannot be resumed. When the implementation call ends with an SDK result error, or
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
- `runs/<runId>/caller/` holds the run's copies of the caller files:
  `system-prompt.md`, and `plugin/.claude-plugin/plugin.json` with
  `plugin/skills/<name>/` (see
  [Caller prompt and skills](#caller-prompt-and-skills)).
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
process stops the setup, fix, check and test commands it started (SIGTERM
to each process group, up to 30 seconds to exit, then SIGKILL), removes
the lock and exits with code 130. Nothing writes `state.json` or `response.json`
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
  the caller files (the errors under
  [Caller prompt and skills](#caller-prompt-and-skills)), checks the run
  cap, makes a run ID, writes `runs/<runId>/request.json` and starts
  `factory run <request.json> --run-id <runId>` with its output appended to
  `runs/<runId>/log.txt`. `branch` is `factory/<task.id>` and
  `worktreePath` is `<FACTORY_HOME>/work/<runId>`. Setup errors (no
  profile, invalid profile, not the repo root, a factory worktree, branch
  exists, unknown base ref) are not checked here; they show
  up through `pipeline_status` and `pipeline_result`. The output also has
  `waitCommand` (see below).
- `pipeline_status({runId})` returns `{runId, status, step?, round?,
  spentUsd?, outcome?, error?, openFindings, nits, resumable, logTail?,
  lastTests?, subagents?}`.
  `openFindings` lists the open blocking findings and `nits` is a count.
  `lastTests` is `{round, passed, durationMs}` from the latest check step
  with a `tests` outcome (within a round, the static retry's check is
  preferred over the first check), taken
  from `response.json` when it exists, else `state.json`; it is absent
  when no gate has run. `subagents` is the number of `factory-worker`
  subagents that finished without an error over every finished
  implementation and static retry call, from the same file; it is absent
  when there were none.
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
then returns without waiting. The run process stops its setup, fix, check
and test commands (SIGTERM, up to 30 seconds, then SIGKILL), removes its
lock and exits with code 130. For runs started
by the MCP server the agent process gets the SIGTERM directly; for runs
started by hand the SDK stops its agent process when the CLI exits. A run
that has not taken its lock yet is signalled through the process recorded
in `spawned.json`. If a later `pipeline_status` or `cancel_pipeline` call
finds the run still alive more than 45 seconds after `cancelled.json` was
written, it sends SIGKILL to the group. The 45 seconds lie past the run's
30-second grace for its own commands, so those get their SIGKILL first.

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
  starts the run only after you say yes. When you name a system-prompt
  file or a skills folder, it adds them as `implementation` and shows them
  in the confirmation with the skills as `caller:<name>`; it never picks
  such files itself. The confirmation always says the implementation
  agent may start `factory-worker` subagents. It refuses to start from a
  factory worktree and names the main checkout to use instead. It then runs the `waitCommand` in the
  background, hands the prompt back, and reports the outcome, findings,
  branch, worktree, subagent counts and agent sessions when the run ends. A saved
  `.factory.json` is left uncommitted.
- `/factory-runs` lists runs; `/factory-runs <runId>` shows one, with its
  `factory-worker` subagent counts;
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
