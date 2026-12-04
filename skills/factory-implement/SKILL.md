---
name: factory-implement
description: Hand a code change in the current repo to factory, which implements and reviews it in its own git worktree while you keep working. Use when the user runs /factory-implement, or asks to have factory build, implement or fix something.
---

# factory-implement

Turn the user's request into a factory task, show it, start the run only on the user's yes, watch it in the background, and report when it ends.

The factory tools are `mcp__factory__get_repo_profile`, `mcp__factory__save_repo_profile`, `mcp__factory__start_pipeline`, `mcp__factory__pipeline_status` and `mcp__factory__pipeline_result`. If they are not available, tell the user the factory MCP server is not registered (see factory's README, "Claude Code skills") and stop.

Never start a run the user has not seen and approved, profile included.

## 1. Input

Use the user's words after the command, or what they point to (an issue, a plan section, a file); read it. If nothing usable is given, ask once what to build.

## 2. Repo and base ref

- Repo: `git rev-parse --show-toplevel` in the session's folder. It must be an absolute path. If this is not a git repo, say so and stop.
- Base ref: `git branch --show-current`. On a detached HEAD it prints nothing; use `git rev-parse HEAD` instead.
- Uncommitted changes: run `git status --porcelain` and ignore any `.factory.json` line. If anything else is listed, the run will not include those changes, because it starts from the base commit; say so in the confirmation (step 5).

## 3. Task

Read enough of the repo to fill the task:

- `id`: a short kebab-case slug from the title, then `-` and 4 random hex digits (for example from `openssl rand -hex 2`), so the branch `factory/<id>` is new. Example: `add-greeting-3f9a`.
- `title`: one line.
- `goal`: what to change and why, in plain words.
- `context`: links and notes the user gave, and anything from the repo both agents need. Leave it out when there is nothing.
- `acceptanceCriteria`: concrete statements a reviewer can check.
- `scope.include`: the narrowest globs that cover the change (source and its tests). Add `scope.exclude` only if needed. Never include `.factory.json` on purpose; factory refuses any change to it anyway.
- `limits.maxRounds`: 3 unless the user says otherwise (1, 2 or 3). `limits.maxBudgetUsd` only if the user gives one.
- Leave `models` out, so factory's defaults apply.

The request has this shape:

```json
{
  "task": {
    "id": "add-greeting-3f9a",
    "title": "Add a greeting",
    "goal": "...",
    "acceptanceCriteria": ["..."],
    "scope": {"include": ["src/**", "test/**"]},
    "context": "..."
  },
  "repo": {"path": "<repo root>", "baseRef": "<branch or commit>"},
  "limits": {"maxRounds": 3}
}
```

## 4. Profile

Call `mcp__factory__get_repo_profile` with `{"repoPath": "<repo root>"}`. It returns `{"path": "<path>", "exists": true|false}` plus `"profile"` or `"error"`.

If it fails with `repo.path is a factory worktree; use the main checkout (<main>)`, the session is inside a factory run's worktree. Tell the user, and that a new run must start from the main checkout named in the error (for example a session opened there); stop.

- `exists` and `profile`: use it as is. It is existing and unchanged; it is still shown in the confirmation.
- `exists` is false: draft a profile (below). It is new.
- `exists` with `error`: show the error, and draft a corrected profile from the current one and the build files. It is changed.

A profile is `{"setup": ["<command>"], "checks": [<check>]}`. Each check is `{"name": "<name>", "command": "<command>"}` with optional `fix`, `when` (globs), `timeoutMs` and `env`. No other keys.

To draft one, read the repo's build files: `package.json` scripts, `pyproject.toml`, `Makefile`, `Cargo.toml`, `go.mod`, lockfiles.

Prefer direct tool invocations (for example `npx eslint .`, `npx tsc --noEmit`, `ruff check .`) over package-script indirection (`npm run lint`) where possible, so the commands shown are the commands that run.

- `setup`: the install commands that the static tools need, matching the lockfile (for example `npm ci`, `uv sync`). Setup runs outside the sandbox, and the agents have no network, so installs belong here.
- `checks`: static checks only: type check, lint, format. Add a `fix` command where the tool has one (for example `npx eslint --fix`, `ruff format`). Tests are not static checks; never add test suites.
- If the repo has no static tools, use `"checks": []`, and say plainly in the confirmation that no checks will run and the reviewer is the only gate.

## 5. Confirm

Show one block with:

- the task fields: id, title, goal, acceptance criteria, scope, context, max rounds, budget if any;
- the repo and base ref;
- the profile's `setup` commands and `checks` (name and command, and `fix` when there is one), always. Setup runs outside the sandbox, so the user must see it every time. Mark the profile "(new)" or "(changed)" when you drafted it, with a line saying it will be saved to the `path` that `get_repo_profile` returned, uncommitted; otherwise mark it "(existing, unchanged)";
- when step 2 found uncommitted changes: a line saying they are not included in the run, which starts from the base commit.

Then ask: "Start this run?"

If the user asks for any change, make it and show the whole block again. Start nothing until the user gives an explicit yes.

## 6. Start

On yes:

1. If the profile is new or changed, call `mcp__factory__save_repo_profile` with `{"repoPath": "<repo root>", "profile": <profile>}`. Tell the user `.factory.json` was written and is not committed; committing it is up to them.
2. Call `mcp__factory__start_pipeline` with `{"request": <request>}`. It returns `{"runId": "<runId>", "branch": "<branch>", "worktreePath": "<worktreePath>", "waitCommand": "<waitCommand>"}`.
3. Show the run ID, branch and worktree path.

## 7. Watch

Run the returned `waitCommand` exactly as given, with the Bash tool and `run_in_background: true`. Never build the command yourself and never change it. Then hand the prompt back to the user: say the run is going and that you will report when it ends. Do not poll.

## 8. Report

When the background task ends:

1. Call `mcp__factory__pipeline_status` with `{"runId": "<runId>"}`. Always do this, also when the wait command exited non-zero: the run may still be going. If the status is still `running`, say so, and run the same `waitCommand` in the background again.
2. If the status is `finished`, call `mcp__factory__pipeline_result` with `{"runId": "<runId>"}`.

Report:

- the outcome (`approved`, `blocked`, `max_rounds`, `budget_exceeded`, `error`), with `error` when there is one;
- the number of rounds and the total cost (`totalCostUsd`);
- open findings, blocking first, each with its file and a one-line summary;
- the nits count;
- on `approved`: the branch and the commit;
- the worktree path;
- for each agent session (`rounds[].implementation.sessionId`, `rounds[].staticRetry.implementation.sessionId`, `rounds[].review.sessionId`): `claude --resume <sessionId>`, run from the worktree.

When the status is `stopped` or `cancelled`, say so with the error if there is one, and that `/factory-runs resume <runId>` continues the run. When it is `failed_to_start`, show `logTail`; it cannot be resumed.

factory never removes a run's worktree or branch. When the run is not `approved`, or the user asks, show the cleanup commands from factory's README with the values filled in, and do not run them:

```sh
git -C <repo> worktree remove --force <worktreePath>
git -C <repo> branch -D <branch>
```

## 9. Errors

Show every tool error as it comes, in its own words (for example `Too many runs (...)`, a request validation error, `Run <runId> is already running`). Do not retry on your own; ask the user what to do.
