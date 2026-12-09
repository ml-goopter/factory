---
name: factory-implement
description: Hand a code change in the current repo to factory, which implements and reviews it in its own git worktree while you keep working. Use when the user runs /factory-implement, or asks to have factory build, implement or fix something.
---

# factory-implement

Turn the user's request into a factory task, show it, start the run only on the user's yes, watch it in the background, and report when it ends.

The factory tools are `get_repo_profile`, `save_repo_profile`, `start_pipeline`, `pipeline_status`, `pipeline_result` and `resume_pipeline`. This skill uses their bare names; your client may add a prefix such as `mcp__factory__` (for example `mcp__factory__start_pipeline`), so call each tool by the name your client offers for it. If they are not available under these bare names, with or without any prefix, tell the user the factory MCP server is not registered (see factory's README, "Claude Code skills") and stop.

Never start a run the user has not seen and approved, profile included.

## 1. Input

Use the user's words after the command, or what they point to (an issue, a plan section, a file); read it. If nothing usable is given, ask once what to build.

When the user gives a system-prompt file or a skills folder, or asks that the run follow their conventions or use their skills from files they name, take those paths for `implementation` (step 3). Never pick files the user did not name.

## 2. Repo and base ref

- Repo: `git rev-parse --show-toplevel` in the session's folder. It must be an absolute path. If this is not a git repo, say so and stop.
- Base ref: `git branch --show-current`. On a detached HEAD it prints nothing; use `git rev-parse HEAD` instead.
- Uncommitted changes: run `git status --porcelain` and ignore any `.factory.json` line. If anything else is listed, the run will not include those changes, because it starts from the base commit; say so in the confirmation (step 5).

## 3. Task

Read enough of the repo to fill the task (fill `tests.suites` after step 4, when you know the profile):

- `id`: a short kebab-case slug from the title, then `-` and 4 random hex digits (for example from `openssl rand -hex 2`), so the branch `factory/<id>` is new. Example: `add-greeting-3f9a`.
- `title`: one line.
- `goal`: what to change and why, in plain words.
- `context`: links and notes the user gave, and anything from the repo both agents need. Leave it out when there is nothing.
- `acceptanceCriteria`: concrete statements a reviewer can check.
- `scope.include`: the narrowest globs that cover the change (source and its tests). Add `scope.exclude` only if needed. Never include `.factory.json` on purpose; factory refuses any change to it anyway.
- `tests.suites`: only when the profile (step 4) has `tests`. Pick the existing test suites the change touches, each a full match of the profile's `tests.suitePattern`, using only the characters `A-Za-z0-9_@./:=+-`, at most 200 characters each, and at most 20 suites. Leave `tests` out when none apply, or when the profile has no `tests` (factory refuses such a task with `Task has tests but the repo profile has no tests command`). A task never carries a test command; it comes only from the profile.
- `limits`: `{}`, with `maxBudgetUsd` only if the user gives a budget. A run has no round limit: it goes on until it is approved, blocked, errors, or spends its budget. It also ends `blocked` when two check attempts in a row fail the same checks with the same changes.
- Leave `models` out, so factory's defaults apply.
- `implementation`: only when step 1 took a system-prompt file or a skills folder. `{"systemPromptFile": "<absolute path>", "skillsDir": "<absolute path>"}`, each key only when given. Resolve each path to an absolute path. Check that:
  - the prompt file exists, is a file, is not empty and is at most 64 KB (65536 bytes);
  - the skills folder holds one `<name>/SKILL.md` folder per skill, each `<name>` made of lowercase letters, digits and hyphens, not starting with a hyphen, at most 64 characters, and each SKILL.md's frontmatter `name` equals its folder name. Hidden entries and files directly in the skills folder are ignored; each skill folder is copied whole, hidden files included. A folder that holds `skills/` is a plugin root; point at its `skills/` folder instead;
  - no symlink inside a skill folder points outside that skill's folder, and the skill folders together are at most 10 MB (10485760 bytes).

  If a check fails, tell the user and ask what to do. factory checks both again when the run starts and refuses it with the reason.

The request has this shape:

```json
{
  "task": {
    "id": "add-greeting-3f9a",
    "title": "Add a greeting",
    "goal": "...",
    "acceptanceCriteria": ["..."],
    "scope": {"include": ["src/**", "test/**"]},
    "context": "...",
    "tests": {"suites": ["<suite>"]}
  },
  "repo": {"path": "<repo root>", "baseRef": "<branch or commit>"},
  "limits": {},
  "implementation": {
    "systemPromptFile": "<absolute path>",
    "skillsDir": "<absolute path>"
  }
}
```

## 4. Profile

Call `get_repo_profile` with `{"repoPath": "<repo root>"}`. It returns `{"path": "<path>", "exists": true|false}` plus `"profile"` or `"error"`.

If it fails with `repo.path is a factory worktree; use the main checkout (<main>)`, the session is inside a factory run's worktree. Tell the user, and that a new run must start from the main checkout named in the error (for example a session opened there); stop.

- `exists` and `profile`: use it as is. It is existing and unchanged; it is still shown in the confirmation.
- `exists` is false: draft a profile (below). It is new.
- `exists` with `error`: show the error, and draft a corrected profile from the current one and the build files. It is changed.

A profile is `{"setup": ["<command>"], "checks": [<check>], "tests": <tests>}`; `setup` and `tests` are optional. Each check is `{"name": "<name>", "command": "<command>"}` with optional `fix`, `when` (globs), `timeoutMs` and `env`. `tests` is `{"command": "<command with {suites} once>", "suitePattern": "<regex>"}` with optional `item` (default `{suite}`), `join` (default `,`), `timeoutMs` (default 900000, a positive integer of at most 2147423647) and `env`. No other keys.

To draft one, read the repo's build files: `package.json` scripts, `pyproject.toml`, `Makefile`, `Cargo.toml`, `go.mod`, lockfiles.

Prefer direct tool invocations (for example `npx eslint .`, `npx tsc --noEmit`, `ruff check .`) over package-script indirection (`npm run lint`) where possible, so the commands shown are the commands that run.

- `setup`: the install commands that the static tools need, matching the lockfile (for example `npm ci`, `uv sync`). Setup runs outside the sandbox, and the agents have no network, so installs belong here.
- `checks`: static checks only: type check, lint, format. Add a `fix` command where the tool has one (for example `npx eslint --fix`, `ruff format`). Tests are not static checks; never add test suites to `checks`.
- `tests`: only for a repo with a known test runner. Draft a `command` that runs the named suites, with `{suites}` where they go (for example `npx tsx --test {suites}` with `"join": " "`), and a `suitePattern` that matches only suite names (for example `"suitePattern": "^test/[A-Za-z0-9_./-]+\\.test\\.ts$"`). Leave `tests` out when there is no clear runner.
- If the repo has no static tools, use `"checks": []`, and say plainly in the confirmation that no checks will run and the reviewer is the only gate.

## 5. Confirm

Show one block with:

- the task fields: id, title, goal, acceptance criteria, scope, context, and the budget; when the user gave no budget, the line "No budget: the run has no upper bound on rounds or cost; it ends when approved, blocked, on error, or when two check attempts in a row fail the same checks with the same changes." and, in the same block, an offer to set a budget;
- the repo and base ref;
- the profile's `setup` commands, `checks` (name and command, and `fix` when there is one) and `tests` when it has one (`command`, `suitePattern`, and `item`, `join`, `timeoutMs` and `env` when set), always. Setup and the test command run outside the sandbox, and the agent gets `run_tests` whenever the profile has `tests`, with or without suites, so the user must see them every time. Mark the profile "(new)" or "(changed)" when you drafted it, with a line saying it will be saved to the `path` that `get_repo_profile` returned, uncommitted; otherwise mark it "(existing, unchanged)";
- when the task has `tests.suites`: the suites, the test command with them filled in (each suite written as `item`, joined with `join`, in place of `{suites}`), and the line "The agent may add suites for test files it writes.";
- whenever the profile has `tests` (existing or drafted) and its command does not run the tests inside a container (judge from the command; when unsure, treat it as host-run): the line "The agent will be able to run code it writes outside the sandbox through run_tests.";
- when step 2 found uncommitted changes: a line saying they are not included in the run, which starts from the base commit;
- when the request has `implementation`: the prompt file path with its size, and the skills folder path with its skill names as `caller:<name>`, followed by the line "The implementation agent and its subagents get this prompt after factory's rules and can use these skills; the reviewer does not. factory copies them into the run, so later edits do not affect it." and the line "The agent and its subagents can read every copied file, everything inside each skill folder included.";
- always: the line "The implementation agent may start factory-worker subagents in the same worktree and sandbox; their cost counts toward the run's cost and budget. Only the implementation agent itself runs tests."

Then ask: "Start this run?"

If the user asks for any change, make it and show the whole block again. Start nothing until the user gives an explicit yes.

## 6. Start

On yes:

1. If the profile is new or changed, call `save_repo_profile` with `{"repoPath": "<repo root>", "profile": <profile>}`. Tell the user `.factory.json` was written and is not committed; committing it is up to them.
2. Call `start_pipeline` with `{"request": <request>}`. It returns `{"runId": "<runId>", "branch": "<branch>", "worktreePath": "<worktreePath>", "waitCommand": "<waitCommand>"}`.
3. Show the run ID, branch and worktree path.

## 7. Watch

Run the returned `waitCommand` exactly as given, with the Bash tool and `run_in_background: true`. Never build the command yourself and never change it. Then hand the prompt back to the user: say the run is going and that you will report when it ends. Do not poll.

## 8. Report

When the background task ends:

1. Call `pipeline_status` with `{"runId": "<runId>"}`. Always do this, also when the wait command exited non-zero: the run may still be going. If the status is still `running`, say so, and run the same `waitCommand` in the background again.
2. If the status is `finished`, call `pipeline_result` with `{"runId": "<runId>"}`.

Report:

- the outcome (`approved`, `blocked`, `budget_exceeded`, `error`, or `max_rounds` (older runs)), with `error` when there is one;
- every entry of `blockers`, in full: on `blocked` the agent's questions come first, then one finding line per open critical or important finding (`F<n> (critical) ...` or `F<n> (important) ...`). When the run stopped for no progress, `blockers` may hold no questions and `error` says why;
- when the result has `answers`: each answer with its round and `by` (`session` when you wrote it, `user` when the user gave it; older answers have no `by`);
- the number of rounds and the total cost (`totalCostUsd`);
- when the run had a test gate, per round: the `tests` outcome of `rounds[].staticCheck.response.outcomes` (and of `rounds[].staticRetry.staticCheck` when there is one) as passed or failed with its duration, or "not run" when the round has none (static checks or scope failed first, or no suites were gated), and the number of agent test runs (`rounds[].agentTestRuns` and `rounds[].staticRetry.agentTestRuns`, 0 when absent);
- per round, the number of factory-worker subagents that finished without an error (a denied, refused or failed Agent call is not counted): `rounds[].implementation.subagents` plus `rounds[].staticRetry.implementation.subagents`, 0 when absent;
- open findings, critical first, then important, each with its severity, file and a one-line summary;
- every minor finding (`nits`) in full, after the open findings, each with its file and claim (not only the count);
- the reviewer's `strengths` and `declinedToJudge` lines from the last round with a review (`rounds[].review.response`; older runs have neither), in full;
- on `approved`: the branch and the commit;
- the worktree path;
- for each agent session (`rounds[].implementation.sessionId`, `rounds[].staticRetry.implementation.sessionId`, `rounds[].review.sessionId`): `claude --resume <sessionId>`, run from the worktree.

When the status is `stopped` or `cancelled`, say so with the error if there is one, and that `/factory-runs resume <runId>` continues the run. When it is `failed_to_start`, show `logTail`; it cannot be resumed.

When the outcome is `blocked`, go on to step 9 and do not show the cleanup commands below: the run is going to be continued.

factory never removes a run's worktree or branch. When the run is not `approved` and is not going to be continued (any outcome other than `blocked`, or a `blocked` run that will not be answered: the user declines, or it has spent its budget), or the user asks, show the cleanup commands from factory's README with the values filled in, and do not run them:

```sh
git -C <repo> worktree remove --force <worktreePath>
git -C <repo> branch -D <branch>
```

## 9. Blocked: answer and continue

A `blocked` run can be continued with an answer. It keeps its worktree, branch, agent session and findings, and goes on with the next round; the answer reaches both agents.

1. A no-progress stop (`error` starts with `No progress:`) always goes to the user: never answer it on your own. Show the user the `error` and the failed checks of the last round, ask what the agent should do differently, and use the user's words as the answer. A broken check or a missing setup dependency is not fixed by an answer; say so, and the user may decline.
2. Otherwise read the agent's questions: the entries of `blockers` that are not finding lines. A finding line starts with the finding id and its severity, as in `F3 (critical) ...` or `F3 (important) ...`. Finding lines are for information only: the implementation agent handles them in the next round. Never answer, dispute or excuse a finding in your answer, since the answer reaches the reviewer as a clarification. For each question, decide whether the user's request (step 1) or the repo settles it.
3. You may answer on your own at most once per run. If the result's `answers` already holds one with `by` `session`, the run has blocked again after your own answer: do not answer again. Show the user the new questions and your earlier answer, and ask for the answer.
4. Otherwise, if every question is settled, write the answer yourself: one plain text that answers each question, citing where the answer comes from. Open findings do not stop you from answering. If a question is not settled, show the questions to the user, ask for the answer, and use the user's words as the answer.
5. Call `resume_pipeline` with `{"runId": "<runId>", "answer": "<answer>", "answeredBy": "session"}` when you wrote the answer, or `"answeredBy": "user"` when the user gave it. It returns `{"runId": "<runId>", "waitCommand": "<waitCommand>"}`.
6. Run the returned `waitCommand` in the background as in step 7, and report as in step 8 when it ends, with each answer and its `by` from `answers` in the result.

A blocked run that has spent its budget cannot be answered; it needs a new run. When the user declines to answer, show the cleanup commands from step 8.

## 10. Errors

Show every tool error as it comes, in its own words (for example `Too many runs (...)`, a request validation error, `Run <runId> is already running`, `Run <runId> did not stop as blocked`, `Run <runId> has spent its budget`, `answer must not be empty`, `answer is larger than 16 KB (<n> bytes)`). Do not retry on your own; ask the user what to do.
