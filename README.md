# factory

factory hands one coding task to Claude agents and brings back a reviewed
commit. It runs on the Claude Agent SDK, in its own git worktree and branch,
so you keep working in your checkout while it runs.

## What factory does

A run loops through rounds until it ends:

1. **Implement.** An implementation agent edits the worktree. It never
   commits.
2. **Check.** factory checks the change set against the task scope, runs
   the repo's static checks, then the test gate when the repo has a test
   command. On a failure the implementation agent gets one retry in the
   same round.
3. **Review.** A read-only review agent reviews the diff and grades each
   finding `critical`, `important` or `minor`. Critical and important
   findings go back to the implementation agent next round and block
   approval until resolved or withdrawn. Minor findings never go back and
   never block; they are listed in the result's `nits`.
4. **Decide.** Approve, start the next round, or stop.
5. **Commit.** On approval factory commits the worktree to the branch
   `factory/<task.id>`.

| Outcome | Meaning |
| --- | --- |
| `approved` | Checks passed and no critical or important finding is open. The response has `commit`. |
| `blocked` | The implementation agent reported `blocked`, or the run made no progress. The response has `blockers`. It can be answered and continued (see [Resume](#resume)). |
| `budget_exceeded` | The run spent `limits.maxBudgetUsd`. `blockers` lists the open critical and important findings. |
| `error` | Something failed; `error` says what. |
| `max_rounds` | Only in older runs, from a round cap factory no longer has. |

factory never pushes, never commits outside its worktree branch, and never
removes a worktree or branch (see [Cleanup](#cleanup)).

## Quick start

Needs Node 22 or later and Claude Code. `<factory>` is the absolute path of
your factory checkout.

```sh
cd <factory>
npm ci
npm run build
node build/src/cli.js doctor
node build/src/cli.js install --claude-code
```

`doctor` checks the setup and prints one line per check with a fix for each
failure (see [CLI](#cli)); fix those before you go on.
`install --claude-code` runs `claude mcp add --scope user` for the
`factory` server with the absolute paths of this Node and of
`build/src/cli.js`, and links the two skills into `~/.claude/skills`. Add
`--dry-run` to see the command and links first. Rebuild after pulling
factory changes. Then, in a Claude Code session in any git repo:

```text
/factory-implement add a hello() function to src/greet.ts that returns 'hello'
/factory-runs
```

`FACTORY_HOME` is optional: unset, runs and worktrees go under `<factory>`
(the package root), never into the directory the server starts in. Set it
to keep them elsewhere; `install` records the value it finds in the
environment.

For one repo only, run `node <factory>/build/src/cli.js install
--claude-code --scope project` in that repo: the server goes into its
`.mcp.json` and the skills into its `.claude/skills`. Links that are already
right are left alone. A different file or link at a skill's path is never
overwritten: install says which one and changes nothing. If `factory` is
already registered, `claude mcp add` fails and no skills are linked; remove
it with `claude mcp remove --scope <scope> factory` and run install again.

Every session with the same `FACTORY_HOME` sees the same runs. For work on
factory itself, `npm run check` runs the type check, lint and tests.

## Other clients and hosts

The commands in this section use `factory` for
`node <factory>/build/src/cli.js`. Run them on the machine where the agents
that call factory run, as the user they run as: a stdio server runs on the
client's machine, and factory's worktrees go next to repos on that machine.

On a new host:

1. Install Node 22 or later and Claude Code, clone factory, then run
   `npm ci` and `npm run build`.
2. Run `factory doctor` and fix every `FAIL`. factory's own agents need a
   Claude login on that machine: `ANTHROPIC_API_KEY`,
   `CLAUDE_CODE_OAUTH_TOKEN`, or a Claude Code login (`claude`, then
   `/login`). The calling agent's login is not passed on to them.
3. Set `git config --global user.name` and `user.email`: factory commits
   to `factory/<task.id>`.
4. Register the server with the client (below).
5. Have the client call `factory_health`. It returns the same checks as
   `doctor`, from the server's own environment, so it shows what the server
   sees rather than what your shell sees.

### Any client that takes an `mcpServers` block

`factory install --mcp-json` prints one with absolute paths and
`FACTORY_HOME`. Save it as the repo's `.mcp.json`, or pass it to Claude Code
with `claude --mcp-config <file>`.

### Paperclip

A Paperclip agent can use factory in three ways. All need the host set up
as above, on the machine where Paperclip runs its agents.

| Way | Use it when | How |
| --- | --- | --- |
| `--mcp-config` in the agent's `extraArgs` | The agent is a Claude Code agent (`claude_local`) and you can edit its adapter config. No admin step. | Save `factory install --mcp-json` to a file, then set `adapterConfig.extraArgs` to `["--mcp-config", "<file>"]`. Claude loads servers passed with `--mcp-config` even under `--strict-mcp-config`; have the agent call `factory_health` to confirm it sees factory. |
| "MCP server URL" connector | You want factory managed as a Paperclip connector. | Run `serve-mcp --http` and add the connector with "Key or token" sign-in; see [HTTP mode](#http-mode). |
| Approved stdio command template | Your Paperclip admins require approved commands. A pasted stdio config stays a draft until it maps to one. | `factory install --paperclip` prints the template body (`command`, `args`, `envKeys` and every tool). A board user creates the template; then map the draft connection to it and install it on the agent. |

Host MCP config (`claude mcp add --scope user`, `.mcp.json`) is not enough
on its own: Paperclip Runner agents use an isolated home, and the CLI engine
starts Claude with `--strict-mcp-config` when Paperclip attaches servers of
its own.

To give the agent the workflows, add `skills/factory-implement` and
`skills/factory-runs` as company skills and attach them to the agent, or let
it fetch the `factory-implement` and `factory-runs` prompts. The skills
accept the tool names Paperclip's gateway gives the tools.

## Using factory

### Claude Code skills

The skills in `skills/` are installed as under [Quick start](#quick-start).
They name the tools by bare name (`start_pipeline`, `pipeline_status`,
...) and accept whatever prefix the client adds, such as Claude Code's
`mcp__factory__` or another tool gateway's; they stop with "not
registered" only when no tool with those bare names is available under any
prefix. They hold no paths into factory; the `waitCommand` the server
returns supplies them.

For clients without skill support, the MCP server also serves both skills
as prompts: `factory-implement` (argument `request`) and `factory-runs`
(optional argument `args`, as after `/factory-runs`). Each returns the
skill's `SKILL.md` without its frontmatter, read from factory's `skills/`
folder when the prompt is fetched, followed by `ARGUMENTS: <argument>`.

`/factory-implement <request>` turns a plain request into a task for the
session's repo (the git root, on the current branch):

- It drafts a `.factory.json` with static checks only when the repo has
  none, and leaves a saved one uncommitted.
- It always shows the task and the profile's setup, check and test commands
  (marked "(existing, unchanged)" when it did not draft them), notes
  uncommitted changes the run will not include, and says the implementation
  agent may start `factory-worker` subagents.
- It adds a system-prompt file or skills folder only when you name one, and
  shows the skills as `caller:<name>`.
- It refuses to start from a factory worktree and names the main checkout.
- It starts only after you say yes, waits in the background, and reports
  the outcome, blockers, findings (critical, then important, then
  minor), the reviewer's strengths and declined-to-judge lines, branch,
  worktree, test results, subagent counts and agent sessions.
- On `blocked` it answers the agent's questions in `blockers` itself when
  your request or the repo settles them, else asks you, then continues the
  run with the answer and says who answered. It never answers the finding
  lines in `blockers` (`F3 (important) ...`): the implementation agent
  handles those next round, and an answer would reach the reviewer as a
  clarification. It answers on its own at most once per run: if the run
  blocks again after its own answer, it shows you the new questions and
  its earlier answer and asks you. A no-progress stop always goes to
  you. A `blocked` run it continues gets no cleanup commands.

`/factory-runs` lists runs; `/factory-runs <runId>` shows one;
`/factory-runs cancel <runId>` and `/factory-runs resume <runId> [answer]`
ask before they act; with an answer, a `blocked` run continues with it.
Cleanup commands are shown, never run.

### CLI

| Command | What it does |
| --- | --- |
| `factory run <requestFile> [--run-id <runId>]` | Runs a request in the foreground and prints the `PipelineResponse` as JSON. A given run ID must be UTC time plus 6 hex digits, such as `20261203T120000-1a2b3c`. |
| `factory resume <runId> [--answer <text> [--answered-by user\|session]]` | Continues a run where it stopped (see [Resume](#resume)) and prints the response. With `--answer`, reopens a `blocked` run with that answer first; `--answered-by` records who wrote it. |
| `factory wait <runId> [--interval <ms>]` | Blocks until the run is not `running`, prints its status (as `pipeline_status`) and exits 0. Checks every 5000 ms by default; no timeout. Also sends the [cancel](#cancel) SIGKILL follow-up. |
| `factory serve-mcp` | Runs the MCP server on stdio. |
| `factory serve-mcp --http [--host <host>] [--port <port>] [--token-file <path>] [--allow-remote]` | Runs the same MCP server over Streamable HTTP at `/mcp`; see [HTTP mode](#http-mode). Default `127.0.0.1:7341`. Exits 1 with `Error: <message>` when it cannot start. |
| `factory doctor` | Checks the setup and prints one line per check: `PASS`, `FAIL` or `WARN`, the check name, what it found and, for a failure, `Fix:` and what to do. Exits 0 when no check fails, 1 otherwise. |
| `factory install --claude-code [--scope user\|project] [--dry-run]` | Registers the MCP server with `claude mcp add` (default scope `user`) and links the skills into `~/.claude/skills`, or `.claude/skills` of the current directory for `project`. Never overwrites a different file or link. `--dry-run` only prints what it would do. See [Quick start](#quick-start). |
| `factory install --mcp-json` | Prints `{"mcpServers": {"factory": {...}}}` with absolute paths and `FACTORY_HOME`. |
| `factory install --paperclip` | Prints a Paperclip stdio command template request body with every server tool, and the next steps on stderr. |

- Exit codes for `run` and `resume`: 0 for `approved`, 1 for any other
  outcome or an error, 2 for bad arguments (the usage line is printed).
  `install` exits 0 on success, 1 on a refusal or a failed `claude mcp add`,
  2 for a missing or unknown target.
- A run that fails during setup still prints JSON with outcome `error`. A
  thrown error (bad request file, unknown run ID) prints `Error: <message>`.
- Before it makes a run folder, `run` checks the request schema, that
  `repo.path` is absolute, the run ID, the caller files and that the run ID
  is unused.
- Without a linked `bin`, use `npm start -- run request.json`. npm runs from
  the package root, so a relative request path resolves there.

`factory doctor` (and the `factory_health` tool) runs these checks, all at
once; only `claude-cli` is a warning, the rest fail the run:

| Check | Passes when | Fix on failure |
| --- | --- | --- |
| `node` | Node is 22 or later. | Install Node 22 or later. |
| `build` | `build/src/cli.js` exists and is not older than any `src/**/*.ts`. | `npm run build` in the package root. |
| `factory-home` | The resolved `FACTORY_HOME` (shown with its source: `from FACTORY_HOME` or `default: package root`) is a writable folder, or does not exist yet under a writable one. | Make it writable, or set `FACTORY_HOME` to a writable folder. |
| `claude-login` | The Agent SDK has a login: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is set, or Claude Code is logged in (`.credentials.json` in `CLAUDE_CONFIG_DIR` or `~/.claude`, or an `oauthAccount` in `.claude.json` in `CLAUDE_CONFIG_DIR` or `~`, where the macOS Keychain login is recorded). Read from the environment and files only; no network. | Log in with `claude` and `/login`, or set one of the two variables. |
| `git` | `git` is on `PATH` and global `user.name` and `user.email` are set. | Install git; `git config --global user.name "<name>"` and the same for `user.email`. |
| `claude-cli` | `claude` is on `PATH`. A warning only: runs use the Agent SDK, but the skills and the MCP registration need Claude Code. | Install Claude Code. |

### MCP tools

The server never runs the loop itself: each run is a detached `factory run`
or `factory resume` process that keeps going after the session closes. The
server keeps no run state in memory; answers come from the run files and
process checks. Errors are MCP tool errors with a plain message.

| Tool | Input | Output |
| --- | --- | --- |
| `start_pipeline` | `{request}` | `{runId, branch, worktreePath, waitCommand}` |
| `pipeline_status` | `{runId}` | `{runId, status, step?, round?, spentUsd?, outcome?, error?, blockers?, openFindings, nits, resumable, logTail?, lastTests?, subagents?}` |
| `pipeline_result` | `{runId}` | The `PipelineResponse` of a `finished` run. |
| `cancel_pipeline` | `{runId}` | `{runId, cancelled: true}`; see [Cancel](#cancel). |
| `resume_pipeline` | `{runId, answer?, answeredBy?}` | `{runId, waitCommand}` |
| `list_runs` | `{limit?}` (1 to 100, default 20) | `[{runId, taskId?, title?, status, step?, outcome?}]`, newest first. |
| `get_repo_profile` | `{repoPath}` | `{path, exists, profile?, error?}` |
| `save_repo_profile` | `{repoPath, profile}` | `{path}` |
| `factory_health` | `{}` | `{ok, checks: [{name, ok, level, detail, fix?}]}`: the `factory doctor` checks (see [CLI](#cli)). `level` is `error` or `warning`; `ok` is false when an `error` check fails. |

- **`start_pipeline`** checks the request schema (the error lists the
  problems), that `repo.path` is absolute, the caller files and the run
  cap. It writes `runs/<runId>/request.json` and starts
  `factory run <request.json> --run-id <runId>`, output appended to
  `runs/<runId>/log.txt`. `worktreePath` is `<FACTORY_HOME>/work/<runId>`.
  Setup errors (profile, repo root, branch, base ref) show up later in
  `pipeline_status` and `pipeline_result`.
- **`pipeline_status`** decides `status` in this order:
  1. `running`: the run lock is live, or the process the server started
     (`spawned.json`) is alive with the same start time. `step` is from
     `state.json`, or `starting` before it exists.
  2. `finished`: `response.json` exists; `outcome`, `error` and
     `blockers` come from it, with the open critical and important
     findings added when an older `response.json` lacks them. `resumable`
     when `state.json` exists and its step is not `done`.
  3. `cancelled` or `stopped`: `state.json` exists, its step is not
     `done`, and no run process is alive. `cancelled` when
     `cancelled.json` is newer than `state.json`, else `stopped`. Both are
     resumable.
  4. `failed_to_start`: no `state.json` and no `response.json`. Not
     resumable. `logTail` is the last 20 lines of `log.txt`.

  `openFindings` lists open critical and important findings; `nits` is
  the count of minor findings. `blockers` lists the agent's blockers on a
  `blocked` run, then one line per open critical or important finding,
  critical first, as `F1 (important) src/a.ts:12: claim`; it is absent
  when there is nothing to list.
  `lastTests` is `{round, passed, durationMs}` from the latest check step
  with a `tests` outcome (a round's retry wins over its first check), from
  `response.json` when it exists, else `state.json`. `subagents` is the
  total of `factory-worker` subagents that finished without an error.
  Both are absent when there is nothing to report.
- **`resume_pipeline`** refuses a running or non-resumable run, checks the
  run cap, moves `response.json` to `history/response-<n>.json` and starts
  `factory resume <runId>` detached, output appended to `log.txt`.
  With `answer` it refuses a running run, checks the answer and the run
  cap, takes the run lock, reopens the `blocked` run with the answer (see
  [Resume](#resume)), releases the lock and starts `factory resume <runId>`
  detached. Without `answer` a `blocked` run stays done and is refused.
  `answeredBy` (`user` or `session`) is stored on the answer; without
  `answer` it is refused with `answeredBy needs an answer`.
- **`list_runs`** takes task fields from `request.json`, or from
  `state.json` for runs made before `request.json` existed.
- **`get_repo_profile`** reads `.factory.json` at the real repository root.
  `repoPath` gets the same checks as `repo.path` (see
  [Where the profile is read](#where-the-profile-is-read)) and must be
  absolute. When the file exists but is invalid, `error` lists the
  problems.
- **`save_repo_profile`** checks `repoPath` the same way and `profile`
  against the profile schema, then writes `.factory.json` atomically as
  2-space JSON with a trailing newline, replacing any file. An invalid
  profile writes nothing. It never commits or changes the repo through git.
- **`waitCommand`** is
  `FACTORY_HOME='<home>' '<node>' '<factory>/build/src/cli.js' wait <runId>`.
  Run it as given, for example as a background shell task. When it exits
  non-zero, ask `pipeline_status`: the run may still be going.

### HTTP mode

For MCP clients that take a server URL instead of a command, such as
Paperclip's "MCP server URL" connector, `serve-mcp --http` serves the same
tools over the MCP Streamable HTTP transport at `/mcp`. It is stateless (no
`Mcp-Session-Id`), answers `POST` only, and replies with plain JSON. Runs
start and behave as with stdio, `waitCommand` included.

```sh
umask 077
openssl rand -hex 32 > ~/.factory-mcp-token
FACTORY_HOME=<factory> node <factory>/build/src/cli.js serve-mcp --http --token-file ~/.factory-mcp-token
```

It prints `factory MCP server listening on http://127.0.0.1:7341/mcp` and
runs until stopped. The server starts agents that edit code and run
commands on this machine, so:

- **A token is required.** It comes from `--token-file`, else the
  `FACTORY_MCP_TOKEN` environment variable; without one the server does not
  start. Surrounding whitespace is trimmed; an empty token, or one with
  whitespace inside, is refused.
- **The token file must be private.** A file readable or writable by group
  or others (any of mode `077` set) is refused; use `chmod 600`.
- **Every request needs `Authorization: Bearer <token>`**, compared in
  constant time. Anything else, on any path, gets `401` with
  `WWW-Authenticate: Bearer`. With the token, other paths get `404` and
  methods other than `POST` get `405`.
- **Loopback only by default.** `--host` defaults to `127.0.0.1`. Another
  host (anything but `127.0.0.0/8`, `::1` or `localhost`, such as
  `0.0.0.0`) is refused unless `--allow-remote` is given, and then a
  warning is printed. The server speaks plain HTTP, so the token crosses
  the network unencrypted: put a TLS proxy or a private network in front
  of a remote listener.

To register it in Paperclip as an "MCP server URL" connector:

1. Start the server as above on the machine whose repos factory should
   work in. Paperclip must reach that address; for Paperclip on the same
   machine keep the loopback default.
2. Add a connector of type "MCP server URL" with URL
   `http://127.0.0.1:7341/mcp` (your host and port if you changed them).
3. Choose "Key or token" as sign-in and paste the contents of the token
   file. Paperclip sends it as `Authorization: Bearer <token>`.

The connector then offers the tools in [MCP tools](#mcp-tools). A `401`
means the token does not match the file the server read; restart the
server after changing the file.

## Configuring a repo

### The profile: `.factory.json`

Each target repo keeps its profile in `.factory.json` at the repo root.
factory's own profile is the `.factory.json` at its root.
The profile must be general to the repo: its `setup`, `checks` and test command template cover the whole repo and never name the modules, files or paths of one task; task-specific suites go in the request's `tests.suites`.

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

Only `setup`, `checks` (required, may be empty) and `tests` are allowed.

- **`setup`**: commands that run once in a new worktree before the first
  agent call, in order, each with a 300000 ms timeout and factory's own
  environment. The first failure ends the run with `error`. Put dependency
  installs here: the agents have no network.
- **`checks`**: static checks only (type check, lint, format), never tests.

| Check key | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Name in the outcomes. |
| `command` | yes | A non-zero exit fails the check. |
| `fix` | no | Runs before the checks; its exit code is ignored. |
| `when` | no | Globs; the check runs only when a changed file matches. |
| `timeoutMs` | no | For `fix` and `command`. Default 300000. |
| `env` | no | Extra environment variables. |

The check step:

1. Collects the change set (`git add -A`, diff against the base commit). If
   a file is out of scope, it stops: no fix or check runs, and a `scope`
   outcome fails the step.
2. Runs the `fix` of every check whose `when` matches.
3. Collects the change set again, runs each matching `command`, and fails
   the `scope` outcome if a fix moved a file out of scope.
4. If all passed and the change set is not empty, runs the [test gate](#tests).

With empty `checks` only the scope check and the test gate run; the
reviewer is the only other gate. A task's own non-empty `checks` replace
the profile's.

Check commands also get `FACTORY_WORKTREE` (the worktree path),
`FACTORY_BASE_REF` (the commit the branch started from), `FACTORY_ROUND`
and `FACTORY_CHANGED_FILES` (a file with one changed path per line), which
win over the same names in `env`. A command past its timeout gets
SIGTERM on its process group, up to 30 seconds, then SIGKILL, and is
reported with exit code 124 and `timed out after <ms>ms`. Output is kept as
its last 200 lines.

Keep check output such as `.eslintcache` or `tsbuildinfo` gitignored. A
check that writes a file git does not ignore makes the worktree guards fire
on every run.

### Tests

`tests` is the only source of a test command: a task names suites, never a
command. Without `tests` there is no test gate and no `run_tests` tool.

The Odoo example runs Hoot suites in an isolated Docker stack per run, named
by `FACTORY_RUN_SLOT`. Replace `<goopter_odoo_docker>` and `<modules>` with
the runner's path and the modules to install:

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

| Key | Required | Meaning |
| --- | --- | --- |
| `command` | yes | Contains `{suites}` exactly once; the filled suites go there. |
| `suitePattern` | yes | A regular expression every suite must fully match. Must compile. |
| `item` | no | One suite, with `{suite}` as placeholder. Default `{suite}`. |
| `join` | no | Joins the filled items. Default `,`. |
| `timeoutMs` | no | Default 900000 (15 minutes); a positive integer, at most 2147423647. |
| `env` | no | Extra environment variables. |

A suite must match `suitePattern`, use only `A-Za-z0-9_@./:=+-`, not start
with `-`, and be at most 200 characters. One run takes 1 to 20 suites.

The test command gets the check variables plus `FACTORY_RUN_ID` and
`FACTORY_RUN_SLOT`: `factory_` and the run ID lowercased, with every
character outside `a-z0-9_` turned into `_` (for example
`factory_20261204t182457_b95c82`), usable as a Compose project or database
name. `run_tests` gets the same minus `FACTORY_CHANGED_FILES`.

**The gate** runs the command once, as the check `tests`, after the static
and scope checks pass:

- Gated suites: the task's `tests.suites` plus the suites the agent lists
  in `testSuites` (each with its test file, at most 20), without
  duplicates. An agent suite is gated only if its file changed inside the
  scope; a dropped one is noted at the top of the output.
- Skipped when no suite is gated, the agent reported `blocked`, or the
  change set is empty.
- A non-zero exit, timeout or invalid suite fails the gate, which goes back
  to the agent in `failedChecks` like a failed static check.
- The outcome holds the filled command (or the template when a suite was
  invalid), and the reviewer sees it.

**The worktree is kept.** factory snapshots the worktree before every test
command and restores it after: untracked files and nested git repositories
the command made are removed; gitignored files are left alone. A gate whose
command changed anything fails. The snapshot is saved in `state.json` as
`testSnapshot` while the command runs; if the process stops before the
restore, `factory resume` restores it first.

**`run_tests`** is the implementation agent's tool when the profile has
`tests`:

- Takes `{suites}` (1 to 20, validated as above), runs the filled command
  outside the sandbox in the worktree, and returns
  `{exitCode, passed, outputTail, durationMs}`. A refused input returns the
  reason as a tool error.
- Always loaded into the prompt, never deferred behind tool search.
- One run at a time; at most 10 calls per implementation call (a retry is a
  second call). Refused calls do not count. A call may last `timeoutMs`
  plus 60000 ms.
- After each call factory restores the worktree (noting any change in the
  output) and unstages the index (`git reset -q`).
- Each call is saved as it finishes and lands in the round as
  `agentTestRuns` (or `staticRetry.agentTestRuns`): suites, exit code,
  duration, changed files, output tail and time. The results are for the
  agent only: they never count toward approval and the reviewer does not
  see them.

### Where the profile is read

- From disk at the real repository root (`<root>/.factory.json`, symlinks
  resolved), at setup and on every resume. Never from the run's worktree.
- `repo.path` must be the work tree root (the real path of
  `git rev-parse --show-toplevel`). A missing path fails with an `ENOENT`
  error naming it.
- `repo.path` must not be at or under `<FACTORY_HOME>/work` (real paths
  compared): an agent can write a `.factory.json` in its worktree, and setup
  runs unsandboxed. Your own `git worktree` checkouts elsewhere are fine.
- These checks apply to `factory run`, `start_pipeline`, every resume and
  the profile tools.

### Profile protection

Setup, fix, check and test commands run unsandboxed, so agents must never
change the profile. The scope check treats the root `.factory.json`, any
case or Unicode-fold variant of the name, and anything under a
`.factory.json/` directory as out of scope, whatever `include` says. Adding,
changing, deleting or renaming one fails the scope check: no fix or check
runs and it is never committed. A `.factory.json` in a subfolder is an
ordinary file. The implementation and worker prompts also forbid touching
it.

## The request

```json
{
  "task": {
    "id": "add-greeting",
    "title": "Add a greeting",
    "goal": "Add a hello() function to src/greet.ts that returns 'hello'.",
    "acceptanceCriteria": ["hello() returns 'hello'", "a test covers hello()"],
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

Unknown keys are refused at every level.

| Field | Required | Notes |
| --- | --- | --- |
| `task.id` | yes | Names the branch `factory/<task.id>`, which must not exist yet. |
| `task.title` | yes | First line of the commit message. |
| `task.goal` | yes | What to change and why. |
| `task.acceptanceCriteria` | yes | Statements the reviewer checks. |
| `task.scope.include` | yes | Globs of files the run may change (dotfiles match). |
| `task.scope.exclude` | no | Globs taken out of `include`. |
| `task.context` | no | Notes for both agents. |
| `task.checks` | no | Checks in the profile format; when not empty they replace the profile's. |
| `task.tests.suites` | no | Suites the gate always runs. Needs `tests` in the profile. |
| `repo.path` | yes | Absolute path of the repository root. |
| `repo.baseRef` | yes | Branch, tag or commit to start from. |
| `limits` | yes | May be `{}`. |
| `limits.maxBudgetUsd` | no | Cap in USD for the whole run. None by default. |
| `models.implementation` | no | `{model, effort}`. Default `claude-opus-5-5`, `high`. |
| `models.review` | no | `{model, effort}`. Default `claude-opus-5-5`, `xhigh`. |
| `implementation.systemPromptFile` | no | See [Caller prompt and skills](#caller-prompt-and-skills). |
| `implementation.skillsDir` | no | See [Caller prompt and skills](#caller-prompt-and-skills). |

- `effort` is `low`, `medium`, `high`, `xhigh` or `max`.
- At setup `repo.baseRef` is resolved to a commit, kept for the whole run.
  The worktree branches from it and every diff uses it, so moving `main`
  during a run changes nothing.
- `task.tests` is validated at setup and on every resume, before any agent
  runs.

### Limits and stopping

- **No round cap.** A run goes on until it is approved, blocked, errors,
  or spends `maxBudgetUsd`. Without a budget it stops only at approval,
  blocked or error.
- **Budget.** Each agent call gets the remaining budget as its cap. factory
  also checks the budget before each implementation and review call and
  when a round ends without approval.
- **No progress.** When two check attempts in a row fail the same checks
  with the same changes (in practice a round's first check and its retry),
  the run ends `blocked`.
- **No changes.** Checks that pass on an empty change set end the run with
  `error`.
- A `partial` implementation status counts like `complete`.
- `limits.maxRounds` is accepted and ignored by the CLI, and by the MCP
  server once a request reaches it. The published `start_pipeline` schema
  no longer lists it, so a strict client that validates against that schema
  refuses a request that still sends it.

### How a round flows

- **Prompts.** The first implementation call gets the whole task. Later
  calls resume the same session with only the round, the open critical
  and important findings (`findingsToAddress`) and the last failed checks
  (`failedChecks`), plus `guidance` (the answers, newest last) when the
  run has answers.
- **Answer.** The implementation agent returns `status` (`complete`,
  `partial`, `blocked`), `summary`, `responses` (each finding `fixed` or
  `disputed`, with a note), `testsRun`, `blockers` and optional
  `testSuites`.
- **Retry.** A failed scope, check or gate gets one retry in the round. If
  the retry fails too, the round goes to the decision.
- **Review.** The reviewer sees the task, the change set, check outcomes,
  `testsRun`, open findings, dispute notes and, when the run has answers,
  `clarifications`, so a change that follows an answer is not a deviation.
  It checks plan alignment (the change matches the task; deviations are
  justified), code quality (separation of concerns, error handling, type
  safety, DRY without premature abstraction, edge cases), architecture
  (design, scalability and performance, security, integration with the
  surrounding code), testing (tests verify real behaviour, edge cases,
  integration tests where they matter, all tests pass) and production
  readiness (migration, backward compatibility, documentation, no obvious
  bugs). The task is a vision document: for behaviour it is silent on,
  the reviewer judges by what a reasonable person using the software would
  expect.
  A finding has `severity`, `category` (`correctness`, `acceptance`,
  `security`, `tests`, `design`, `style`), file, evidence and an optional
  fix; factory numbers them `F1`, `F2`, ... The reviewer marks each prior
  finding `resolved`, `unresolved` or `withdrawn`. Severities:
  - `critical` (must fix): bugs, security issues, data loss risks, broken
    functionality.
  - `important` (should fix): architecture problems, missing features or
    acceptance criteria, poor error handling, test gaps. A test the task
    asked for that is missing or did not run, or a claimed test that
    fails, is at least important.
  - `minor` (nice to have): code style, optimisation opportunities,
    documentation polish.

  Critical and important findings go to the open list and block approval
  until the reviewer marks them resolved or withdrawn; minor findings go
  to `nits` and never block. The review also returns `strengths` (what the
  change does well) and `declinedToJudge` (one line per behaviour set
  aside as outside the task, with the reason); both are kept in
  `rounds[].review.response`. Runs stored before these severities load
  with `blocking` read as `important` and `nit` as `minor`, in
  `state.json`, `response.json` and `history/` files.
- **Commit.** The message is the task title, a blank line and
  `factory run <runId>`. factory first checks the worktree still matches
  the diff the checks saw.

The `PipelineResponse` has `runId`, `outcome`, `branch`, `commit`,
`worktreePath`, `openFindings`, `nits`, `rounds` (every agent call and
check step), `totalCostUsd`, `error`, `blockers` and `answers`.
`blockers` lists, when `outcome` is `blocked`, the last implementation
call's `blockers` (usually empty when the run stopped for no progress),
then one line per open critical or important finding, critical first. It
is present when `outcome` is `blocked` or a critical or important finding
is open. `answers` (`{round, text, at, by?}`, newest last)
is present only when the run has answers.

## Subagents, caller prompt and skills

### Subagents

The implementation agent can hand parts of its task to `factory-worker`
subagents through the `Agent` tool. That is its only subagent type.

- **Prompt.** factory's worker rules: work in this worktree inside the
  scope the parent names; never touch the root `.factory.json`; never
  commit, push or change branches; do not run the test suite; finish with a
  short report of the files changed. The caller's system prompt comes last.
- **Tools.** The implementation agent's model and tools, caller skills
  included, but not `Agent` and not `run_tests`.
- **Delegation rules** (in the main prompt): give a worker an independent,
  well-defined part (separate files or modules, or a broad read-only
  search); do small or coupled work yourself; never give two running
  workers overlapping files; check their changes before reporting. The
  main agent owns the final response.
- **Only the main agent runs tests.** A test run restores the whole
  worktree, so it would undo a running worker's edits. The CLI never runs
  `run_tests` alongside another tool call (it is not read-only, so not
  concurrency-safe), and with background tasks off an `Agent` call returns
  only when its worker is done. The prompt also forbids tests in the same
  turn as starting workers or while one runs, and asks for one test run
  over the combined change afterwards.
- **Limits.** Built-in agent types (`general-purpose`, `Explore`, `Plan`,
  ...) off, `Agent(fork)` disallowed, spawn depth 1, foreground only, at
  most 3 at once. factory sets `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1`,
  `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`,
  `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=3` and
  `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`.
- **Sandbox and cost.** Same worktree, sandbox and `acceptEdits` mode as
  the main agent. Their cost is in the implementation call's cost and
  counts toward `maxBudgetUsd`.
- **Count.** Workers that finished without an error (a denied, refused or
  failed `Agent` call does not count) are in the round as
  `implementation.subagents` (and `staticRetry.implementation.subagents`)
  when above 0, and in total as `subagents` in `pipeline_status`.

The review agent has no `Agent`, no `Skill`, no caller prompt and no caller
skills.

**Verified live** on 2026-12-04 (run 20261204T225140-ec6464): the agent
started only `factory-worker`; the worker's Bash ran in the sandbox; the
worker had no `run_tests`; its cost was in the call's cost; the caller
prompt reached the main agent and the worker; the reviewer was untouched.
Not yet seen live: a worker using `Edit` or `Write` (it used Bash), and an
attempted fork.

**Known:** a worker sees the Claude Code CLI's bundled skills next to the
caller skills. The SDK's agent definition has no filter for this (its
`skills` field only preloads skills), so factory cannot turn them off.

### Caller prompt and skills

`implementation.systemPromptFile` and `implementation.skillsDir` give the
implementation agent and its workers your own system prompt and skills.
Either may be left out. The reviewer never gets them.

- **Prompt file:** an absolute path to a file (symlinks followed), at most
  65536 bytes, valid UTF-8, not empty after trimming. Its text comes after
  factory's rules, never instead of them.
- **Skills folder:** an absolute path to a folder of `<name>/SKILL.md`
  folders. Pass a plugin's `skills/` folder, not the plugin root.
  - `<name>`: lowercase letters, digits and hyphens, not starting with a
    hyphen, at most 64 characters, equal to the frontmatter `name`. A
    leading byte order mark is ignored; an empty `name:` counts as missing.
  - Frontmatter top-level keys may only be `name`, `description`,
    `license`, `version`, `argument-hint` and `when_to_use` (exact,
    case-sensitive). Indented continuation lines, blank lines and `#`
    comments are fine; any other key, a `{...}` flow mapping, a `? ` key or
    a list item is refused. Keys such as `allowed-tools`, `context`,
    `agent` or `hooks` could approve `Edit` or `Write` outside the
    worktree, run hooks or start forked subagents.
  - `\r\n`, `\r` and `\n` all end a line; U+0085, U+2028 or U+2029 in the
    frontmatter is refused.
  - Hidden entries and files directly in the folder are ignored; every
    other subfolder must be a valid skill.
  - Each skill folder is copied whole, hidden files included, and the
    agent can read every copied file. A symlink inside is followed only
    when its real path stays inside that skill's folder. All skills
    together hold at most 10485760 bytes.
  - They load as a plugin named `caller` (`caller:<name>`), with MCP
    discovery off. Only those skills are enabled, and the `Skill` tool is
    there only when the run has skills.

**Copies.** `start_pipeline` and `factory run` check both paths before
making a run folder; setup checks them again after the repo, profile, base
ref and branch checks, then copies them into `runs/<runId>/caller/` before
the worktree is made:

- The copy is atomic (a temporary folder renamed into place), so a failed
  copy leaves no `caller/`. A leftover `caller/` with no `state.json` is
  removed first; next to a `state.json` it is kept and the run ends with
  an error.
- It holds `system-prompt.md`, `plugin/.claude-plugin/plugin.json`,
  `plugin/skills/<name>/` and `skills.json` (the skill list).
- Every implementation call, resumed ones included, reads only the copies,
  so later edits to the originals change nothing.
- A resume fails when the prompt copy is missing, a skill in `skills.json`
  has no folder, or a skill folder has no `SKILL.md`. A copy made before
  `skills.json` existed loads the folders present.

## Safety model

### Sandbox and permissions

- **Implementation agent:** `Read`, `Edit`, `Write`, `Bash`, `Glob`,
  `Grep`, `Agent`, plus `Skill` with caller skills and `run_tests` with a
  test spec. Bash runs in the Claude Code sandbox with no unsandboxed
  escape and without asking; edits are accepted (`acceptEdits`). Writes are
  limited to the worktree plus the sandbox's default write set (not yet
  verified). Anything else that would ask is denied. At most 1000 turns.
- **Network:** not granted to the sandbox; with no permission callback an
  unlisted host is expected to be denied. Managed settings can still allow
  domains. Not yet verified live. Expect `npm install` or network tests to
  fail inside the agent.
- **Review agent:** `Read`, `Grep`, `Glob`, `Bash`, in the same sandbox.
  Every command that needs approval goes through factory's check, which
  allows only:
  - `git diff`, `git show`, `git log`, `git status` made of
    `A-Za-z0-9 ._/:=@^~+,%-`, without `--output` or `--ext-diff`;
  - the exact commands in the implementation agent's `testsRun`;
  - the run's check commands.

  Claude Code approves commands it classifies as read-only without asking
  factory, and `Read` can read outside the worktree. At most 1000 turns.
- **Both agents** run with no setting sources (`settingSources: []`) and
  `strictMcpConfig`, so no MCP servers (such as claude.ai connectors) load;
  the only MCP tool is factory's `run_tests`.
- **Git hooks:** every factory git command has
  `-c core.hooksPath=/dev/null`, and the commit also `--no-verify`, so no
  hook runs, husky-style hooks included. These commands run outside the
  sandbox, and hook scripts in the repo are files the agent can edit.

### What runs unsandboxed

- `setup` commands, once, in the worktree.
- `fix` and check commands (profile or `task.checks`), only when every
  changed file git sees is in scope. An in-scope change to a file a check
  executes still runs.
- The test command, for the gate and `run_tests`. The agent only names
  suites; factory validates them before filling the command.

### Guards

- The scope check runs before any fix or check, and again after fixes.
- Before review and before commit, the diff must equal the one the checks
  saw. After review, `git status` and the diff must be unchanged. A failed
  guard ends the run with `error`.
- Test commands cannot change the worktree (snapshot and restore).

### Accepted risks

Accepted, not guarded:

- Agents can edit gitignored files, such as package code in `node_modules`
  outside `node_modules/.bin`. The scope check and guards see only what git
  shows. Setup, fix and check commands run unsandboxed and may load that
  code.
- A host-run test command (for example `npm test`) runs code the agent
  wrote outside the sandbox, through `run_tests` and the gate. The command
  comes only from the protected profile, so each repo opts in. A command
  that tests in a container (as the Odoo example) keeps that code there.
- Scripts a caller skill ships run through the agent's sandboxed Bash,
  with writes limited to the worktree plus the sandbox's default write set.

## Runs on disk

The factory root is `FACTORY_HOME`, or factory's package root (the folder
that holds `build/`) when it is unset or empty; never the current
directory, which under a host may be the target repo. Keep it on a
local filesystem: the run lock uses a hard link, which some network
filesystems lack. `runs/` and `work/` are git-ignored.

| Path | Contents |
| --- | --- |
| `runs/<runId>/request.json` | The request. |
| `runs/<runId>/state.json` | Run state, saved after every step. |
| `runs/<runId>/response.json` | The final response. |
| `runs/<runId>/pid` | The run lock, while a process runs the run. |
| `runs/<runId>/spawned.json` | `{pid, processStart, at}`, written by the MCP server right after it starts a process, so the run counts as running before the lock. |
| `runs/<runId>/log.txt` | Output of a run started through the MCP server. |
| `runs/<runId>/cancelled.json` | `{at}`, written by `cancel_pipeline`. |
| `runs/<runId>/history/response-<n>.json` | Earlier responses, moved on resume. |
| `runs/<runId>/caller/` | Copies of the caller files. |
| `work/<runId>` | The worktree, on branch `factory/<task.id>`. |

| Environment variable | Used by | Meaning |
| --- | --- | --- |
| `FACTORY_HOME` | CLI, MCP server | Optional factory root, used as given. Default: the package root. |
| `FACTORY_MAX_RUNS` | MCP server | Run cap. Default 20, also for a value that is not a positive integer. |
| `FACTORY_MCP_TOKEN` | `serve-mcp --http` | Bearer token when `--token-file` is not given. |

### Run lock

`factory run` and `factory resume` first take `runs/<runId>/pid`: the
process ID, run ID and process start time. It is live only while that
process exists with the same start time; a stale lock is replaced. A
second `run` or `resume` of a live run is refused (see
[CLI and MCP errors](#cli-and-mcp)). The lock goes when the process exits.
On SIGTERM or SIGINT the process stops its setup, fix, check and test
commands (SIGTERM to each group, up to 30 seconds, then SIGKILL), removes
the lock and exits 130. Nothing is saved then, so the run stays at its last
step and can be resumed.

### Run cap

`FACTORY_MAX_RUNS` (set in the server's `env`) caps runs with a live lock
or a live `spawned.json` process. `start_pipeline` and `resume_pipeline`
refuse at the cap; nothing is queued. One server starts runs one at a
time, so one session stays within the cap; separate servers starting in
the same instant can slip past it. Hand-started `factory run`s count when
they share `FACTORY_HOME`, but are not limited by it.

### Cancel

`cancel_pipeline` stops the run now, like a crash: it writes
`cancelled.json`, sends SIGTERM to the run's process group, and returns.

- The run stops its own commands (30-second grace), removes its lock and
  exits 130. An MCP-started run's agent process gets the SIGTERM directly;
  for a hand-started run the SDK stops it when the CLI exits. A run without
  its lock yet is signalled through `spawned.json`.
- A later `pipeline_status`, `cancel_pipeline` or `factory wait` that finds
  the run alive 45 seconds or more after `cancelled.json` sends SIGKILL to
  the group, after the run's own 30-second grace.
- The run keeps its last saved step, shows as `cancelled` and can be
  resumed.
- The interrupted agent call's cost is not counted: the SDK reports cost
  only in its final result.
- Cancelled during implementation before its first session ID was saved,
  it resumes in a fresh session on a partly edited worktree.
- Cancelled during setup (no `state.json`), it cannot be resumed, shows as
  `failed_to_start`, and may leave the branch and worktree.

### Resume

`factory resume <runId>` or `resume_pipeline` continues where the run
stopped:

- A run at step `done` prints its saved response. A run is done when a
  step ended it: approval, `blocked`, a budget found spent before a call,
  or `implementation made no changes`. A run that stopped on a thrown error
  (an agent call failing or hitting its budget cap, a guard, a git failure)
  keeps its step and can be resumed.
- Otherwise an existing `response.json` moves to
  `history/response-<n>.json` first, so there is no stale result.
- It re-reads the profile, re-validates `task.tests`, loads the caller
  copies and restores a saved `testSnapshot`.
- A run that failed in setup has no `state.json` and cannot be resumed.
- When the implementation call ends with an SDK result error or no result
  message (`no_result`) and the run has no session ID yet, that call's
  session ID is kept and resume continues it. A thrown error (process or
  network failure) keeps none, even if the stream reported one.
- After a worktree guard error the run cannot finish: resume stops at the
  pre-review guard, unless the review's cost reached `maxBudgetUsd` (then
  `budget_exceeded`). Clean up and start a new run.

With an answer (`factory resume <runId> --answer <text>` or
`resume_pipeline` with `answer`), a run that ended `blocked` is reopened:

- Only a run whose step is `done` and whose `response.json` has outcome
  `blocked` can be answered; any other gets `Run <runId> did not stop as
  blocked`. A no-progress stop is `blocked` too.
- A blocked run that has spent `limits.maxBudgetUsd` is refused with `Run
  <runId> has spent its budget` and nothing changes. An answer never
  changes the budget or the request; such a run needs a new run.
- The answer is trimmed, must not be empty and is at most 16 KB (16384
  bytes of UTF-8).
- The run keeps its worktree, branch, implementation session and findings
  ledger. factory moves to the next round at step `implementation`, clears
  `error` and adds `{round, text, at, by?}` to `answers` (`by` is `user`
  or `session` when given, and absent in older runs); it saves
  `state.json` first, then moves `response.json` to
  `history/response-<n>.json`.
- The next round's implementation call resumes the same session with the
  answers as `guidance`, and the review gets them as `clarifications`
  (see [How a round flows](#how-a-round-flows)).
- The run cap and run lock apply as for any resume. A run that was
  reopened but then stopped before it finished (for example a failed
  spawn) takes a plain resume; a second answer on it gets `Run <runId> did
  not stop as blocked`.

### Agent sessions

Every agent call is a saved Claude Code session:
`rounds[].implementation.sessionId`,
`rounds[].staticRetry.implementation.sessionId` and
`rounds[].review.sessionId`. Open one from the worktree:

```sh
cd <FACTORY_HOME>/work/<runId>
claude --resume <sessionId>
```

### Cleanup

factory removes no worktree or branch. When done, in the target repo:

```sh
git -C <repo> worktree remove --force <FACTORY_HOME>/work/<runId>
git -C <repo> branch -D factory/<task.id>
```

## Errors reference

The CLI prints `Error: <message>`; MCP tools return the plain message.
Setup errors end the run with outcome `error` and the text in `error`.

### Request and setup

| Error | Cause |
| --- | --- |
| `repo.path must be absolute` | Relative `repo.path` in `factory run`, `factory resume` or `start_pipeline`; a resume from another directory would resolve it differently. |
| `repoPath must be absolute` | Relative `repoPath` in the profile tools. |
| `repo.path must be the repository root (<toplevel>)` | Not the work tree root (also for `repoPath`). |
| `repo.path is a factory worktree; use the main checkout (<main>)` | Under `<FACTORY_HOME>/work`. `(<main>)` is left out when git cannot tell. |
| `No repo profile: <root>/.factory.json not found` | No profile. |
| `Invalid repo profile <path>: <issues>` | Not valid JSON, or fails the schema. |
| `Task has tests but the repo profile has no tests command` | `task.tests` without `tests` in the profile. |
| `Task tests: <reason>` | An invalid task suite (reasons below). |
| `Base ref <baseRef> not found` | `repo.baseRef` names no commit. A non-git path reports git's own error. |
| `setup command failed: <command> (exit <code>)` | A setup command failed; its output tail follows. |
| `Run copy exists: <path>` | A `caller/` copy sits next to a `state.json`. |
| `Run copy missing: <path>` | A caller copy is missing on resume. |

An existing branch fails with this; a failed setup command leaves the
worktree and branch, so the same task ID fails this way next time:

```text
Branch factory/<task.id> already exists. Remove its worktree (git -C <repo> worktree remove --force <path>), then delete the branch (git -C <repo> branch -D factory/<task.id>), or use a new task id.
```

Suite reasons (task suites, the gate and `run_tests`):

- `<n> test suites given; at most 20 allowed`
- `test suite "<suite>" is longer than 200 characters`
- `test suite "<suite>" must not start with -`
- `test suite "<suite>" contains characters outside ^[A-Za-z0-9_@./:=+-]+$`
- `test suite "<suite>" does not match <suitePattern>`

### Caller files

`<p>` is the path as given, `<name>` the skill folder.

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
- `implementation.skillsDir: <name> has no SKILL.md`; a plugin root
  usually fails as `implementation.skillsDir: skills has no SKILL.md` (or
  `<first folder> has no SKILL.md`)
- `implementation.skillsDir: <name>/SKILL.md frontmatter name is <found>, expected <name>`
  (`<found>` is `missing` for no or an empty `name`)
- `implementation.skillsDir: <name>/SKILL.md sets <key>, which factory does not allow`
  (the first key not allowed, or the whole line when it is not
  `key: value`)
- `implementation.skillsDir: <name>/SKILL.md has an unsupported line break`
- `implementation.skillsDir: <name> links outside its folder: <entry>`
  (`<entry>` relative to the skill folder)
- `implementation.skillsDir is larger than 10485760 bytes`
- `implementation.skillsDir: <name> could not be copied: <code>` (an entry
  cannot be read during the checks, or the copy fails at setup)

### During a run

| Error or output | Cause |
| --- | --- |
| `implementation made no changes` | Checks passed on an empty change set. Outcome `error`. |
| `No progress: the last two check attempts failed the same checks with the same changes` | Outcome `blocked`. |
| `worktree changed since the static check` | The worktree differs from what the checks saw, before review or commit. |
| `review agent modified the worktree` | `git status` or the diff changed during review. |
| `Files changed outside the task scope:` | Output of the failed `scope` check, then the paths. |
| `Not gated: <suite> (<file> not changed in scope)` | An agent suite left out of the gate. |
| `Test command changed the worktree:` | The gate's command changed the listed files; the gate fails. |
| `Test command changed the worktree (reverted): <paths>` | A `run_tests` command changed files; they were restored. |
| `timed out after <ms>ms` | A command passed its timeout; exit code 124. |
| `A test run is already in progress` | `run_tests` called while another runs. |
| `Test run limit reached for this round` | The 11th `run_tests` call in one implementation call. |
| `Agent run failed: <subtype>` | An agent call ended with an SDK error subtype (such as `error_max_turns`) and no error text; with text, the text is the message. |
| `Agent stream ended without a result message.` | The stream ended early (`no_result`). |

An agent answer that fails the response schema ends the run with `error`,
the schema problems as the message.

### CLI and MCP

| Error | Cause |
| --- | --- |
| `Invalid run ID <runId>` | `--run-id` is not in the run ID form. |
| `Run <runId> already exists` | The run ID has a `state.json` or `response.json`. |
| `Run <runId> already has a different request` | The run's `request.json` holds another request. |
| `Run <runId> is already running` | A live lock or spawned process, including a `run --run-id` still in setup. |
| `Run <runId> not found` | Unknown or malformed run ID; `factory wait` exits 1 with it. |
| `Run <runId> has not finished` | `pipeline_result` on a run that is not `finished`. |
| `Run <runId> is not running` | `cancel_pipeline` with no live lock or spawned process. |
| `Run <runId> cannot be resumed (<status>)` | `resume_pipeline` on a done run, or one with no `state.json`. |
| `Run <runId> did not stop as blocked` | An answer for a run that is not done with outcome `blocked`. |
| `Run <runId> has spent its budget` | An answer for a blocked run whose `spentUsd` reached `limits.maxBudgetUsd`. |
| `answer must not be empty` | The answer is empty or only whitespace. |
| `answeredBy needs an answer` | `resume_pipeline` with `answeredBy` but no `answer`. |
| `answer is larger than 16 KB (<n> bytes)` | The answer is over 16384 bytes of UTF-8. |
| `Too many runs (<n> running, cap <cap>)` | The run cap is reached. |
| `Cannot read start time of process <pid>` | The lock could not read its own start time with `ps`. |
| `serve-mcp --http needs a token: pass --token-file <path> or set FACTORY_MCP_TOKEN` | HTTP mode without a token. |
| `Token file <path> is open to group or others; run chmod 600 <path>` | The token file's mode has group or other bits. |
| `Token file <path> is not a file` | `--token-file` names a folder or other non-file. |
| `Token file <path> is empty` / `... must not contain whitespace` | The token file holds no usable token; `FACTORY_MCP_TOKEN ...` for the variable. |
| `Host <host> is not a loopback address; add --allow-remote to listen on it` | A non-loopback `--host` without `--allow-remote`. |

## Troubleshooting

**Anything about setup.** Run `factory doctor`, or have the client call
`factory_health`. Each failed check comes with a fix. `factory-home` shows
which folder runs go to and why; `claude-login` is the usual cause of runs
that fail at once on a new host.

**The client lists no factory tools.** The server is not registered with
that client, or the client ignores the config it was registered in. For
Claude Code check `claude mcp list` from the repo; for Paperclip see
[Paperclip](#paperclip).

**Agents stop at launch with a schema error.** factory passes agents a JSON
Schema draft-07 output schema, because the installed Claude Code cannot
validate against the 2020-12 meta-schema zod names by default; with that,
every agent stopped at launch. Keep `target: 'draft-7'` in `src/agent.ts`.

**A run ended `blocked` with `No progress: ...`.** The agent failed the same
checks twice with an identical diff. Read the last round's `staticCheck`
and `staticRetry.staticCheck` outcomes. Usual causes: a check that fails
whatever the change (broken tool, a dependency missing from `setup`, a
check that needs the network), or a task that cannot be done inside its
scope. A plain resume does not continue a done run: `factory resume`
prints the saved result again, and `resume_pipeline` refuses it with `Run
<runId> cannot be resumed (finished)`. When an answer can change what the
agent does (for example a scope or approach decision), answer it (see
[Resume](#resume)); otherwise fix the cause, clean up, and start a new
run.

**Stale Odoo test stacks.** goopter_odoo_docker's `run-worktree-tests.sh`
removes a leftover `goopter-test-factory_*` stack, running or stopped,
before the next run on that slot (with
[PR #50](https://github.com/goopterbiz/goopter_odoo_docker/pull/50), not
yet merged). factory gives test commands 30 seconds after SIGTERM, so the
runner's own cleanup runs on timeout or cancel. To clean up by hand:
`docker compose -p goopter-test-<FACTORY_RUN_SLOT> down -v`.

**The worktree guards fire on every run.** A check writes a file git does
not ignore; gitignore it.

**The run failed to start.** `failed_to_start` shows `logTail`; read
`runs/<runId>/log.txt`. Setup failures are in `response.json` as outcome
`error`. Neither can be resumed.

**`npm install` or network tests fail in the agent.** The sandbox has no
network. Move installs to `setup`; run network tests through `tests`.
