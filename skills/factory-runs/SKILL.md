---
name: factory-runs
description: List factory runs, show one run's status and result, or cancel or resume a run. Use when the user runs /factory-runs, or asks how a factory run is going, what it found, or to stop or continue one.
---

# factory-runs

The factory tools are `list_runs`, `pipeline_status`, `pipeline_result`, `cancel_pipeline` and `resume_pipeline`. This skill uses their bare names; your client may add a prefix such as `mcp__factory__` (for example `mcp__factory__list_runs`), so call each tool by the name your client offers for it. If they are not available under these bare names, with or without any prefix, tell the user the factory MCP server is not registered (see factory's README, "Claude Code skills") and stop.

Show every tool error as it comes, in its own words. Do not retry on your own.

## No argument: list

Call `list_runs` with `{}` (20 runs, newest first). Show a short table: run ID, task (`taskId` and `title`), status, step, outcome. Leave a cell empty when the field is missing.

## `<runId>`: show one run

1. Call `pipeline_status` with `{"runId": "<runId>"}`.
2. If the status is `finished`, call `pipeline_result` with `{"runId": "<runId>"}`.

Report:

- the status, and the step and round while it is `running`;
- `lastTests` from the status when present: the round, passed or failed, and the duration;
- `subagents` from the status when present, as the number of factory-worker subagents that finished without an error over the finished implementation calls (a denied, refused or failed Agent call is not counted);
- the outcome (`approved`, `blocked`, `budget_exceeded`, `error`, or `max_rounds` (older runs)), with `error` when there is one;
- every entry of `blockers` in full (the agent's blockers on `blocked`, then open critical and important findings), and on `blocked` that `/factory-runs resume <runId> <answer>` continues the run with an answer;
- `answers` from the result when present: each answer with its round and `by` (`user` or `session`; older answers have none);
- the number of rounds and the cost (`totalCostUsd`, or `spentUsd` before the run finished);
- when the run had a test gate, per round from the result: the `tests` outcome of `rounds[].staticCheck.response.outcomes` (and of `rounds[].staticRetry.staticCheck` when there is one) as passed or failed with its duration, or "not run" when the round has none, and the number of agent test runs (`rounds[].agentTestRuns` and `rounds[].staticRetry.agentTestRuns`, 0 when absent);
- per round from the result, the number of factory-worker subagents that finished without an error (a denied, refused or failed Agent call is not counted): `rounds[].implementation.subagents` plus `rounds[].staticRetry.implementation.subagents`, 0 when absent;
- open findings, critical first, then important, each with its severity, file and a one-line summary;
- every minor finding (`nits`) in full, after the open findings, each with its file and claim;
- the reviewer's `strengths` and `declinedToJudge` lines from the last round with a review (`rounds[].review.response`; older runs have neither), in full;
- on `approved`: the branch and the commit;
- the worktree path, from the result;
- for each agent session (`rounds[].implementation.sessionId`, `rounds[].staticRetry.implementation.sessionId`, `rounds[].review.sessionId`): `claude --resume <sessionId>`, run from the worktree.

When the status is `stopped` or `cancelled`, say so with the error if there is one, and that `/factory-runs resume <runId>` continues the run. When it is `failed_to_start`, show `logTail`; it cannot be resumed.

## `cancel <runId>`

Show the run's status (`pipeline_status`) and ask the user to confirm. Only on an explicit yes, call `cancel_pipeline` with `{"runId": "<runId>"}`. Say that the run stops now, keeps its last saved step, shows as `cancelled`, and can be resumed with `/factory-runs resume <runId>`.

## `resume <runId> [answer]`

Without an answer: show the run's status (`pipeline_status`) and ask the user to confirm. Only on an explicit yes, call `resume_pipeline` with `{"runId": "<runId>"}`.

With an answer: do not make the plain call above. Show the run's status; the run must be `finished` with outcome `blocked`; otherwise say so and stop. Show the run's `blockers` and the answer, and ask the user to confirm the answer. The answer is for the agent's questions; the finding lines in `blockers` (`F<n> (critical) ...` or `F<n> (important) ...`) go to the implementation agent next round anyway, and an answer about a finding reaches the reviewer as a clarification. Only on an explicit yes, call `resume_pipeline` with `{"runId": "<runId>", "answer": "<answer>", "answeredBy": "user"}`. The run goes on with the next round in the same worktree and session, and the answer reaches both agents.

Either way it returns `{"runId": "<runId>", "waitCommand": "<waitCommand>"}`.

Run the returned `waitCommand` exactly as given, with the Bash tool and `run_in_background: true`. Never build the command yourself and never change it. Hand the prompt back to the user and do not poll.

When the background task ends, report the run as under "show one run" above. Always call `pipeline_status` first, also when the wait command exited non-zero: the run may still be going. If it is still `running`, say so, and run the same `waitCommand` in the background again.

## Cleanup

factory never removes a run's worktree or branch, and neither does this skill. When the user asks how to clean up, show these commands with the values you know filled in (the worktree path and branch from the run's result; the branch is also `factory/<taskId>` from `list_runs`) and the rest left as placeholders, and do not run them:

```sh
git -C <repo> worktree remove --force <worktreePath>
git -C <repo> branch -D <branch>
```
