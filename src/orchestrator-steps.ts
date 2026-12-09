import type {QueryFn} from './agent.js';
import type {CallerFiles} from './caller-files.js';
import {DEFAULT_MODELS} from './contracts.js';
import type {
  AgentCall,
  AgentTestRun,
  ImplementationRequest,
  ImplementationResponse,
  PipelineOutcome,
  PipelineResponse,
  ReviewRequest,
  Round,
  RunState,
  StaticCheck,
  StaticCheckOutcome,
  StaticCheckRequest,
  StaticCheckResponse,
  Task,
  TestSpec,
} from './contracts.js';
import {applyReview, decide, findingBlockers} from './decide.js';
import {collectChangeSet, commitAll, git} from './git.js';
import {runImplementation} from './implementation.js';
import {runReview} from './review.js';
import {saveState} from './run-store.js';
import {runStaticCheck, testEnv} from './static-check.js';

export interface StepContext {
  state: RunState;
  queryFn: QueryFn;
  runsDir: string;
  checks: StaticCheck[];
  tests?: TestSpec;
  caller?: CallerFiles;
  pending?: AgentCall<ImplementationRequest, ImplementationResponse>;
}

export interface Ending {
  outcome: PipelineOutcome;
  commit?: string;
  error?: string;
}

export function branchName(task: Task): string {
  return `factory/${task.id}`;
}

function remainingBudget(state: RunState): number | undefined {
  const max = state.request.limits.maxBudgetUsd;
  return max === undefined ? undefined : max - state.spentUsd;
}

function budgetSpent(state: RunState): boolean {
  const remaining = remainingBudget(state);
  return remaining !== undefined && remaining <= 0;
}

function currentRound(state: RunState): Round | undefined {
  return state.rounds.find(round => round.round === state.round);
}

function requireRound(state: RunState): Round {
  const round = currentRound(state);
  if (!round) {
    throw new Error(`Run ${state.runId} has no record of round ${state.round}`);
  }
  return round;
}

function latestImplementation(round: Round) {
  return (round.staticRetry ?? round).implementation;
}

function latestStaticCheck(round: Round): StaticCheckResponse {
  return (round.staticRetry ?? round).staticCheck.response;
}

function failing(response: StaticCheckResponse): StaticCheckOutcome[] {
  return response.outcomes.filter(outcome => outcome.exitCode !== 0);
}

function failingNames(response: StaticCheckResponse): string {
  return JSON.stringify(
    failing(response)
      .map(outcome => outcome.name)
      .sort(),
  );
}

function previousFailedCheck(
  state: RunState,
  round: Round,
): StaticCheckResponse | undefined {
  if (round.staticRetry) return round.staticCheck.response;
  const previous = state.rounds.find(item => item.round === round.round - 1);
  const check = previous && latestStaticCheck(previous);
  return check && !check.passed ? check : undefined;
}

function madeNoProgress(state: RunState, round: Round): boolean {
  const current = latestStaticCheck(round);
  const previous = previousFailedCheck(state, round);
  return (
    !current.passed &&
    previous !== undefined &&
    !previous.passed &&
    previous.changes.diff === current.changes.diff &&
    failingNames(previous) === failingNames(current)
  );
}

function answerTexts(state: RunState): string[] | undefined {
  const answers = state.answers ?? [];
  return answers.length > 0 ? answers.map(answer => answer.text) : undefined;
}

function withGuidance(
  state: RunState,
  request: ImplementationRequest,
): ImplementationRequest {
  const guidance = answerTexts(state);
  return guidance ? {...request, guidance} : request;
}

function implementationRequest(state: RunState): ImplementationRequest {
  const task = state.request.task;
  const current = currentRound(state);
  if (current) {
    return withGuidance(state, {
      task,
      round: state.round,
      findingsToAddress: [],
      failedChecks: failing(current.staticCheck.response),
    });
  }
  const previous = state.rounds.find(round => round.round === state.round - 1);
  const lastCheck = previous && latestStaticCheck(previous);
  return withGuidance(state, {
    task,
    round: state.round,
    findingsToAddress: state.ledger.open,
    failedChecks: lastCheck && !lastCheck.passed ? failing(lastCheck) : [],
  });
}

function disputes(round: Round): ReviewRequest['disputes'] {
  const notes = new Map<string, string>();
  const calls = [round.implementation, round.staticRetry?.implementation];
  for (const call of calls) {
    for (const response of call?.response.responses ?? []) {
      if (response.action === 'disputed') {
        notes.set(response.findingId, response.note);
      }
    }
  }
  return [...notes].map(([findingId, note]) => ({findingId, note}));
}

async function moveTo(ctx: StepContext, step: RunState['step']) {
  ctx.state.step = step;
  await saveState(ctx.runsDir, ctx.state);
}

interface WorktreeSnapshot {
  status: string;
  diff: string;
}

async function worktreeSnapshot(state: RunState): Promise<WorktreeSnapshot> {
  const {request, worktreePath, baseCommit} = state;
  const changes = await collectChangeSet(
    worktreePath,
    baseCommit,
    request.task.scope,
  );
  const status = await git(worktreePath, ['status', '--porcelain']);
  return {status, diff: changes.diff};
}

const WORKTREE_MODIFIED = 'review agent modified the worktree';
const WORKTREE_CHANGED = 'worktree changed since the static check';
const NO_CHANGES = 'implementation made no changes';

function lastLine(message: string): string {
  const lines = message
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
  return lines.at(-1) ?? '';
}

async function commitApproved(state: RunState, round: Round): Promise<string> {
  const {request, worktreePath, baseCommit} = state;
  const current = await collectChangeSet(
    worktreePath,
    baseCommit,
    request.task.scope,
  );
  if (current.diff !== latestStaticCheck(round).changes.diff) {
    throw new Error(WORKTREE_CHANGED);
  }
  const trailer = `factory run ${state.runId}`;
  const message = `${request.task.title}\n\n${trailer}`;
  const head = await git(worktreePath, ['log', '-1', '--format=%B']);
  if (lastLine(head) === trailer) {
    const sha = await git(worktreePath, ['rev-parse', 'HEAD']);
    return sha.trim();
  }
  return commitAll(worktreePath, message);
}

function recordSnapshot(ctx: StepContext) {
  return async (tree: string | undefined) => {
    if (tree === undefined) delete ctx.state.testSnapshot;
    else ctx.state.testSnapshot = tree;
    await saveState(ctx.runsDir, ctx.state);
  };
}

function agentTests(ctx: StepContext, spec: TestSpec) {
  const {state} = ctx;
  return {
    spec,
    baseRef: state.baseCommit,
    env: testEnv(spec, {
      worktreePath: state.worktreePath,
      baseRef: state.baseCommit,
      round: state.round,
      runId: state.runId,
    }),
    record: async (run: AgentTestRun) => {
      state.pendingTestRuns = [...(state.pendingTestRuns ?? []), run];
      await saveState(ctx.runsDir, state);
    },
    snapshot: recordSnapshot(ctx),
  };
}

export async function implementationStep(
  ctx: StepContext,
): Promise<Ending | undefined> {
  const {state} = ctx;
  if (budgetSpent(state)) return {outcome: 'budget_exceeded'};
  const call = await runImplementation(implementationRequest(state), {
    worktreePath: state.worktreePath,
    sessionId: state.implementationSessionId,
    model:
      state.request.models?.implementation ?? DEFAULT_MODELS.implementation,
    maxBudgetUsd: remainingBudget(state),
    queryFn: ctx.queryFn,
    tests: ctx.tests && agentTests(ctx, ctx.tests),
    caller: ctx.caller,
  });
  state.spentUsd += call.costUsd;
  state.implementationSessionId = call.sessionId;
  ctx.pending = call;
  await moveTo(ctx, 'static_check');
  return undefined;
}

export async function staticCheckStep(
  ctx: StepContext,
): Promise<Ending | undefined> {
  const {state, pending} = ctx;
  if (!pending) {
    await moveTo(ctx, 'implementation');
    return undefined;
  }
  const request: StaticCheckRequest = {
    worktreePath: state.worktreePath,
    baseRef: state.baseCommit,
    round: state.round,
    checks: ctx.checks,
    scope: state.request.task.scope,
  };
  if (ctx.tests && pending.response.status !== 'blocked') {
    request.tests = {
      spec: ctx.tests,
      suites: state.request.task.tests?.suites ?? [],
      agentSuites: pending.response.testSuites ?? [],
      runId: state.runId,
    };
  }
  const response = await runStaticCheck(request, {
    snapshot: recordSnapshot(ctx),
  });
  ctx.pending = undefined;
  const current = currentRound(state);
  const staticCheck = {request, response};
  const agentTestRuns = state.pendingTestRuns;
  delete state.pendingTestRuns;
  const runs = agentTestRuns && agentTestRuns.length > 0 ? {agentTestRuns} : {};
  if (current) {
    current.staticRetry = {implementation: pending, staticCheck, ...runs};
  } else {
    state.rounds.push({
      round: state.round,
      implementation: pending,
      staticCheck,
      ...runs,
    });
  }
  if (pending.response.status === 'blocked') {
    await moveTo(ctx, 'decide');
  } else if (response.passed && response.changes.files.length === 0) {
    return {outcome: 'error', error: NO_CHANGES};
  } else if (response.passed) {
    await moveTo(ctx, 'review');
  } else {
    await moveTo(ctx, current ? 'decide' : 'implementation');
  }
  return undefined;
}

export async function reviewStep(
  ctx: StepContext,
): Promise<Ending | undefined> {
  const {state} = ctx;
  if (budgetSpent(state)) return {outcome: 'budget_exceeded'};
  const round = requireRound(state);
  const implementation = latestImplementation(round);
  const check = latestStaticCheck(round);
  const request: ReviewRequest = {
    task: state.request.task,
    round: state.round,
    changes: check.changes,
    staticChecks: check.outcomes,
    testsRun: implementation.response.testsRun,
    priorFindings: state.ledger.open,
    disputes: disputes(round),
  };
  const clarifications = answerTexts(state);
  if (clarifications) request.clarifications = clarifications;
  const before = await worktreeSnapshot(state);
  if (before.diff !== check.changes.diff) {
    throw new Error(WORKTREE_CHANGED);
  }
  const call = await runReview(request, {
    worktreePath: state.worktreePath,
    model: state.request.models?.review ?? DEFAULT_MODELS.review,
    maxBudgetUsd: remainingBudget(state),
    staticCommands: ctx.checks.map(item => item.command),
    queryFn: ctx.queryFn,
  });
  state.spentUsd += call.costUsd;
  const after = await worktreeSnapshot(state);
  if (before.status !== after.status || before.diff !== after.diff) {
    throw new Error(WORKTREE_MODIFIED);
  }
  const applied = applyReview(state.ledger, call.response);
  state.ledger = applied.ledger;
  round.review = {...call, response: applied.response};
  await moveTo(ctx, 'decide');
  return undefined;
}

export async function decideStep(
  ctx: StepContext,
): Promise<Ending | undefined> {
  const {state} = ctx;
  const round = requireRound(state);
  const decision = decide({
    implementationStatus: latestImplementation(round).response.status,
    staticPassed: latestStaticCheck(round).passed,
    openFindings: state.ledger.open,
    spentUsd: state.spentUsd,
    maxBudgetUsd: state.request.limits.maxBudgetUsd,
    noProgress: madeNoProgress(state, round),
  });
  if (decision.kind === 'approve') {
    return {outcome: 'approved', commit: await commitApproved(state, round)};
  }
  if (decision.kind === 'next_round') {
    state.round += 1;
    await moveTo(ctx, 'implementation');
    return undefined;
  }
  return decision.reason === undefined
    ? {outcome: decision.outcome}
    : {outcome: decision.outcome, error: decision.reason};
}

export function buildResponse(
  state: RunState,
  ending: Ending,
): PipelineResponse {
  const response: PipelineResponse = {
    runId: state.runId,
    outcome: ending.outcome,
    branch: branchName(state.request.task),
    worktreePath: state.worktreePath,
    openFindings: state.ledger.open,
    nits: state.ledger.nits,
    rounds: state.rounds,
    totalCostUsd: state.spentUsd,
  };
  if (ending.commit !== undefined) response.commit = ending.commit;
  if (state.answers !== undefined && state.answers.length > 0) {
    response.answers = state.answers;
  }
  const last = state.rounds.at(-1);
  const blockers = [
    ...(ending.outcome === 'blocked' && last
      ? latestImplementation(last).response.blockers
      : []),
    ...findingBlockers(state.ledger.open),
  ];
  if (ending.outcome === 'blocked' || blockers.length > 0) {
    response.blockers = blockers;
  }
  if (
    (ending.outcome === 'error' || ending.error !== undefined) &&
    state.error !== undefined
  ) {
    response.error = state.error;
  }
  return response;
}
