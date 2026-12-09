import {readdir, readFile, stat} from 'node:fs/promises';
import path from 'node:path';

import type {
  Finding,
  PipelineOutcome,
  PipelineResponse,
  Round,
  RunState,
} from './contracts.js';
import {findingBlockers} from './decide.js';
import {readLiveLock, readLiveSpawned} from './run-lock.js';
import {
  isRunId,
  loadRequest,
  loadResponse,
  loadState,
  runDir,
} from './run-store.js';

export type RunStatusKind =
  'running' | 'finished' | 'stopped' | 'cancelled' | 'failed_to_start';

export interface RunStatus {
  runId: string;
  status: RunStatusKind;
  step?: RunState['step'] | 'starting';
  round?: number;
  spentUsd?: number;
  outcome?: PipelineOutcome;
  error?: string;
  blockers?: string[];
  openFindings: Finding[];
  nits: number;
  resumable: boolean;
  logTail?: string;
  lastTests?: {round: number; passed: boolean; durationMs: number};
  subagents?: number;
}

export interface RunSummary {
  runId: string;
  taskId?: string;
  title?: string;
  status: RunStatusKind;
  step?: RunStatus['step'];
  outcome?: PipelineOutcome;
}

const LOG_TAIL_LINES = 20;

async function mtimeMs(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function optionalState(
  runsDir: string,
  runId: string,
): Promise<RunState | undefined> {
  if (
    (await mtimeMs(path.join(runDir(runsDir, runId), 'state.json'))) ===
    undefined
  ) {
    return undefined;
  }
  return loadState(runsDir, runId);
}

export async function optionalResponse(
  runsDir: string,
  runId: string,
): Promise<PipelineResponse | undefined> {
  if (
    (await mtimeMs(path.join(runDir(runsDir, runId), 'response.json'))) ===
    undefined
  ) {
    return undefined;
  }
  return loadResponse(runsDir, runId);
}

async function readLogTail(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.slice(-LOG_TAIL_LINES).join('\n');
}

function lastTests(rounds: Round[]): RunStatus['lastTests'] {
  for (const round of [...rounds].reverse()) {
    for (const step of [round.staticRetry?.staticCheck, round.staticCheck]) {
      const tests = step?.response.outcomes.find(
        outcome => outcome.name === 'tests',
      );
      if (tests) {
        return {
          round: round.round,
          passed: tests.exitCode === 0,
          durationMs: tests.durationMs,
        };
      }
    }
  }
  return undefined;
}

function subagents(rounds: Round[]): number {
  let total = 0;
  for (const round of rounds) {
    total += round.implementation.subagents ?? 0;
    total += round.staticRetry?.implementation.subagents ?? 0;
  }
  return total;
}

function withRounds(status: RunStatus, rounds: Round[]): RunStatus {
  const result = {...status};
  const tests = lastTests(rounds);
  if (tests) result.lastTests = tests;
  const count = subagents(rounds);
  if (count > 0) result.subagents = count;
  return result;
}

function withBlockers(status: RunStatus, listed?: string[]): RunStatus {
  const findings = findingBlockers(status.openFindings);
  const blockers = [
    ...(listed ?? []).filter(blocker => !findings.includes(blocker)),
    ...findings,
  ];
  return listed !== undefined || blockers.length > 0
    ? {...status, blockers}
    : status;
}

function fromState(
  runId: string,
  status: RunStatusKind,
  state: RunState | undefined,
  resumable: boolean,
): RunStatus {
  return withRounds(
    withBlockers({
      runId,
      status,
      step: state?.step,
      round: state?.round,
      spentUsd: state?.spentUsd,
      error: state?.error,
      openFindings: state?.ledger.open ?? [],
      nits: state?.ledger.nits.length ?? 0,
      resumable,
    }),
    state?.rounds ?? [],
  );
}

async function isLive(runsDir: string, runId: string): Promise<boolean> {
  return (
    (await readLiveLock(runsDir, runId)) !== undefined ||
    (await readLiveSpawned(runsDir, runId)) !== undefined
  );
}

export async function readRunStatus(
  runsDir: string,
  runId: string,
): Promise<RunStatus> {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
  const dir = runDir(runsDir, runId);
  if (await isLive(runsDir, runId)) {
    const state = await optionalState(runsDir, runId);
    return {
      ...fromState(runId, 'running', state, false),
      step: state?.step ?? 'starting',
    };
  }
  const response = await optionalResponse(runsDir, runId);
  const state = await optionalState(runsDir, runId);
  if (response) {
    const finished: RunStatus = {
      runId,
      status: 'finished',
      step: state?.step,
      round: state?.round,
      spentUsd: response.totalCostUsd,
      outcome: response.outcome,
      error: response.error,
      openFindings: response.openFindings,
      nits: response.nits.length,
      resumable: state !== undefined && state.step !== 'done',
    };
    return withRounds(
      withBlockers(finished, response.blockers),
      response.rounds,
    );
  }
  if (state && state.step !== 'done') {
    const stateTime = await mtimeMs(path.join(dir, 'state.json'));
    const cancelTime = await mtimeMs(path.join(dir, 'cancelled.json'));
    const cancelled =
      cancelTime !== undefined &&
      stateTime !== undefined &&
      cancelTime > stateTime;
    return fromState(runId, cancelled ? 'cancelled' : 'stopped', state, true);
  }
  if ((await mtimeMs(dir)) === undefined) {
    throw new Error(`Run ${runId} not found`);
  }
  return {
    runId,
    status: 'failed_to_start',
    openFindings: [],
    nits: 0,
    resumable: false,
    logTail: await readLogTail(path.join(dir, 'log.txt')),
  };
}

async function runIds(runsDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(runsDir, {withFileTypes: true});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && isRunId(entry.name))
    .map(entry => entry.name);
}

async function orUndefined<T>(load: Promise<T>): Promise<T | undefined> {
  try {
    return await load;
  } catch {
    return undefined;
  }
}

async function taskFields(
  runsDir: string,
  runId: string,
): Promise<{taskId?: string; title?: string}> {
  const request =
    (await orUndefined(loadRequest(runsDir, runId))) ??
    (await orUndefined(optionalState(runsDir, runId)))?.request;
  return request ? {taskId: request.task.id, title: request.task.title} : {};
}

async function summarize(runsDir: string, runId: string): Promise<RunSummary> {
  const summary: RunSummary = {
    runId,
    ...(await taskFields(runsDir, runId)),
    status: 'failed_to_start',
  };
  let status: RunStatus;
  try {
    status = await readRunStatus(runsDir, runId);
  } catch {
    return summary;
  }
  summary.status = status.status;
  if (status.step !== undefined) {
    summary.step = status.step;
  }
  if (status.outcome !== undefined) {
    summary.outcome = status.outcome;
  }
  return summary;
}

export async function listRuns(
  runsDir: string,
  limit: number,
): Promise<RunSummary[]> {
  const ids = (await runIds(runsDir))
    .sort()
    .reverse()
    .slice(0, Math.max(0, limit));
  return Promise.all(ids.map(runId => summarize(runsDir, runId)));
}

export async function countLiveRuns(runsDir: string): Promise<number> {
  const ids = await runIds(runsDir);
  const live = await Promise.all(ids.map(runId => isLive(runsDir, runId)));
  return live.filter(Boolean).length;
}
