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

Each target repo needs a profile in `repos/<name>.json`. factory picks the
profile whose `repo` resolves to the request's `repo.path`.

```json
{
  "repo": "/Users/me/Src/myrepo",
  "setup": ["npm ci"],
  "checks": [
    {"name": "typecheck", "command": "npx tsc --noEmit"},
    {"name": "lint", "command": "npx gts lint", "fix": "npx gts fix"},
    {"name": "eslint", "command": "npx eslint src test", "when": ["src/**"]}
  ]
}
```

- `setup` runs once in a new worktree, before the first agent call.
- Checks are static: type checks, linters, formatters. The review agent
  reruns the tests the implementation agent ran.
- The profile or the task must give at least one check. `fix` runs before
  `command`. `when` limits a check to change sets that touch a matching file.
  `timeoutMs` defaults to 300000. `env` adds environment variables.
- Checks also get `FACTORY_WORKTREE`, `FACTORY_BASE_REF` (the commit the
  branch started from), `FACTORY_ROUND` and `FACTORY_CHANGED_FILES` (a file
  with one changed path per line).
- A task's own `checks` replace the profile's checks.
- Keep check output such as `.eslintcache` or `tsbuildinfo` gitignored. A
  check that writes a file git does not ignore changes the worktree, and the
  worktree guards then fire on every run.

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
factory resume 20261203T120000-1a2b3c
```

Without a linked `bin`, use `npm start -- run request.json`. npm runs the
script from the package root, so a relative request path and the
`FACTORY_HOME` fallback resolve there.

Both commands print the `PipelineResponse` as JSON. The exit code is 0 when
the outcome is `approved`, 1 for any other outcome or an error, and 2 for bad
arguments. A run that fails during setup (no profile, base ref not found,
branch exists, setup command failed) still prints a JSON response with
outcome `error` and an `error` field. A thrown error, such as a bad request
file or an unknown run id, prints `Error: <message>` instead of JSON.

`factory resume <runId>` continues a run from the step where it stopped. A
finished run prints its saved response. A run that failed during setup (no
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

- `repos/` holds the repo profiles.
- `runs/<runId>/state.json` is the run state, saved after every step.
- `runs/<runId>/response.json` is the final response.
- `work/<runId>` is the git worktree for the run, on branch
  `factory/<task.id>`.

`runs/` and `work/` are git-ignored. factory does not remove worktrees; use
`git worktree remove` in the target repo when done.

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
