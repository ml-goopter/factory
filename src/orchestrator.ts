import {existsSync} from 'node:fs';
import {mkdir, rm} from 'node:fs/promises';
import path from 'node:path';

import {AgentRunError} from './agent.js';
import type {QueryFn} from './agent.js';
import {callerDir, copyCallerFiles, loadCallerFiles} from './caller-files.js';
import {PipelineRequestSchema} from './contracts.js';
import type {
  PipelineRequest,
  PipelineResponse,
  RepoProfile,
  RunState,
  Task,
  TestSpec,
} from './contracts.js';
import {emptyLedger} from './decide.js';
import {branchExists, createWorktree, git, resolveCommit} from './git.js';
import {
  branchName,
  buildResponse,
  decideStep,
  implementationStep,
  reviewStep,
  staticCheckStep,
} from './orchestrator-steps.js';
import type {Ending, StepContext} from './orchestrator-steps.js';
import {
  loadRepoProfile,
  requireUsableRepoRoot,
  resolveChecks,
} from './repo-profiles.js';
import {
  isRunId,
  loadResponse,
  loadState,
  newRunId,
  runDir,
  saveResponse,
  saveState,
} from './run-store.js';
import {restoreWorktree, runSetup} from './static-check.js';
import {validateSuites} from './test-spec.js';

export interface PipelineDeps {
  queryFn: QueryFn;
  factoryHome: string;
  now?: () => Date;
}

function runsDir(deps: PipelineDeps): string {
  return path.resolve(deps.factoryHome, 'runs');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveTests(task: Task, profile: RepoProfile): TestSpec | undefined {
  if (task.tests && !profile.tests) {
    throw new Error('Task has tests but the repo profile has no tests command');
  }
  const suites = task.tests?.suites ?? [];
  if (profile.tests && suites.length > 0) {
    const valid = validateSuites(profile.tests, suites);
    if (!valid.ok) throw new Error(`Task tests: ${valid.error}`);
  }
  return profile.tests;
}

async function prepare(
  state: RunState,
  factoryHome: string,
  runsDir: string,
): Promise<string | undefined> {
  const {task, repo} = state.request;
  try {
    const root = await requireUsableRepoRoot(repo.path, factoryHome);
    const profile = await loadRepoProfile(root);
    resolveTests(task, profile);
    state.baseCommit = await resolveCommit(root, repo.baseRef);
    const branch = branchName(task);
    if (await branchExists(root, branch)) {
      return `Branch ${branch} already exists. Remove its worktree (git -C ${repo.path} worktree remove --force <path>), then delete the branch (git -C ${repo.path} branch -D ${branch}), or use a new task id.`;
    }
    const runPath = runDir(runsDir, state.runId);
    await mkdir(runPath, {recursive: true});
    if (!existsSync(path.join(runPath, 'state.json'))) {
      await rm(callerDir(runPath), {recursive: true, force: true});
    }
    await copyCallerFiles(state.request, runPath);
    await createWorktree(root, state.baseCommit, branch, state.worktreePath);
    const outcomes = await runSetup(state.worktreePath, profile.setup ?? []);
    const failed = outcomes.find(outcome => outcome.exitCode !== 0);
    if (failed) {
      return `setup command failed: ${failed.command} (exit ${failed.exitCode})\n${failed.outputTail}`;
    }
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
}

export async function runPipeline(
  request: PipelineRequest,
  deps: PipelineDeps,
  opts: {runId?: string} = {},
): Promise<PipelineResponse> {
  if (opts.runId !== undefined && !isRunId(opts.runId)) {
    throw new Error(`Run ${opts.runId} not found`);
  }
  const parsed = PipelineRequestSchema.parse(request);
  const runId = opts.runId ?? newRunId(deps.now?.());
  const state: RunState = {
    runId,
    request: parsed,
    worktreePath: path.resolve(deps.factoryHome, 'work', runId),
    baseCommit: '',
    round: 1,
    step: 'implementation',
    rounds: [],
    spentUsd: 0,
    ledger: emptyLedger(),
  };
  const problem = await prepare(state, deps.factoryHome, runsDir(deps));
  if (problem !== undefined) {
    state.error = problem;
    const response = buildResponse(state, {outcome: 'error'});
    await saveResponse(runsDir(deps), response);
    return response;
  }
  await saveState(runsDir(deps), state);
  return continueRun(state, deps);
}

async function advance(ctx: StepContext): Promise<Ending | undefined> {
  switch (ctx.state.step) {
    case 'implementation':
      return implementationStep(ctx);
    case 'static_check':
      return staticCheckStep(ctx);
    case 'review':
      return reviewStep(ctx);
    case 'decide':
      return decideStep(ctx);
    case 'done':
      throw new Error(`Run ${ctx.state.runId} is already done`);
  }
}

async function finish(
  ctx: StepContext,
  ending: Ending,
  step?: RunState['step'],
): Promise<PipelineResponse> {
  const response = buildResponse(ctx.state, ending);
  await saveResponse(ctx.runsDir, response);
  if (step) ctx.state.step = step;
  await saveState(ctx.runsDir, ctx.state);
  return response;
}

function keepImplementationSession(state: RunState, error: AgentRunError) {
  if (
    state.step === 'implementation' &&
    state.implementationSessionId === undefined &&
    error.sessionId !== ''
  ) {
    state.implementationSessionId = error.sessionId;
  }
}

async function restoreTestSnapshot(ctx: StepContext): Promise<void> {
  const {state} = ctx;
  if (state.testSnapshot === undefined) return;
  await restoreWorktree(state.worktreePath, state.testSnapshot);
  await git(state.worktreePath, ['reset', '-q']);
  delete state.testSnapshot;
  await saveState(ctx.runsDir, state);
}

export async function continueRun(
  state: RunState,
  deps: PipelineDeps,
): Promise<PipelineResponse> {
  if (state.step === 'done') {
    throw new Error(`Run ${state.runId} is already done`);
  }
  const ctx: StepContext = {
    state,
    queryFn: deps.queryFn,
    runsDir: runsDir(deps),
    checks: [],
  };
  let ending: Ending | undefined;
  try {
    const {task, repo} = state.request;
    const root = await requireUsableRepoRoot(repo.path, deps.factoryHome);
    const profile = await loadRepoProfile(root);
    ctx.checks = resolveChecks(task, profile);
    ctx.tests = resolveTests(task, profile);
    ctx.caller = await loadCallerFiles(
      state.request,
      runDir(ctx.runsDir, state.runId),
    );
    await restoreTestSnapshot(ctx);
    while (!ending) {
      ending = await advance(ctx);
    }
    if (ending.error === undefined) delete state.error;
    else state.error = ending.error;
  } catch (error) {
    if (error instanceof AgentRunError) state.spentUsd += error.costUsd;
    if (
      error instanceof AgentRunError &&
      error.subtype === 'error_max_budget_usd'
    ) {
      delete state.error;
      ending = {outcome: 'budget_exceeded'};
    } else {
      if (error instanceof AgentRunError)
        keepImplementationSession(state, error);
      state.error = messageOf(error);
      ending = {outcome: 'error'};
    }
    return finish(ctx, ending);
  }
  return finish(ctx, ending, 'done');
}

export async function resumeRun(
  runId: string,
  deps: PipelineDeps,
): Promise<PipelineResponse> {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
  const state = await loadState(runsDir(deps), runId);
  if (state.step === 'done') {
    return loadResponse(runsDir(deps), runId);
  }
  return continueRun(state, deps);
}
