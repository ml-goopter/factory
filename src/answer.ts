import {stat} from 'node:fs/promises';
import path from 'node:path';

import type {RunState} from './contracts.js';
import {
  archiveResponse,
  loadResponse,
  loadState,
  runDir,
  saveState,
} from './run-store.js';

export const MAX_ANSWER_BYTES = 16384;

export function validateAnswer(answer: string): string {
  const text = answer.trim();
  if (text === '') {
    throw new Error('answer must not be empty');
  }
  const bytes = Buffer.byteLength(answer, 'utf8');
  if (bytes > MAX_ANSWER_BYTES) {
    throw new Error(`answer is larger than 16 KB (${bytes} bytes)`);
  }
  return text;
}

async function hasResponse(runsDir: string, runId: string): Promise<boolean> {
  try {
    await stat(path.join(runDir(runsDir, runId), 'response.json'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function answerBlockedRun(
  runsDir: string,
  runId: string,
  answer: string,
  now: Date,
): Promise<RunState> {
  const text = validateAnswer(answer);
  const state = await loadState(runsDir, runId);
  const notBlocked = new Error(`Run ${runId} did not stop as blocked`);
  if (state.step !== 'done') throw notBlocked;
  if (!(await hasResponse(runsDir, runId))) throw notBlocked;
  const response = await loadResponse(runsDir, runId);
  if (response.outcome !== 'blocked') throw notBlocked;
  const budget = state.request.limits.maxBudgetUsd;
  if (budget !== undefined && state.spentUsd >= budget) {
    throw new Error(`Run ${runId} has spent its budget`);
  }
  state.round += 1;
  state.step = 'implementation';
  delete state.error;
  state.answers = [
    ...(state.answers ?? []),
    {round: state.round, text, at: now.toISOString()},
  ];
  await saveState(runsDir, state);
  await archiveResponse(runsDir, runId);
  return state;
}
