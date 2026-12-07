import type {Answer, AnswerBy, RunState} from './contracts.js';
import {optionalResponse} from './run-status.js';
import {archiveResponse, loadState, saveState} from './run-store.js';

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

function notBlocked(runId: string): Error {
  return new Error(`Run ${runId} did not stop as blocked`);
}

export async function answerBlockedRun(
  runsDir: string,
  runId: string,
  answer: string,
  now: Date,
  by?: AnswerBy,
): Promise<RunState> {
  const text = validateAnswer(answer);
  const state = await loadState(runsDir, runId);
  if (state.step !== 'done') throw notBlocked(runId);
  const response = await optionalResponse(runsDir, runId);
  if (response?.outcome !== 'blocked') throw notBlocked(runId);
  const budget = state.request.limits.maxBudgetUsd;
  if (budget !== undefined && state.spentUsd >= budget) {
    throw new Error(`Run ${runId} has spent its budget`);
  }
  state.round += 1;
  state.step = 'implementation';
  delete state.error;
  const entry: Answer = {round: state.round, text, at: now.toISOString()};
  if (by !== undefined) entry.by = by;
  state.answers = [...(state.answers ?? []), entry];
  await saveState(runsDir, state);
  await archiveResponse(runsDir, runId);
  return state;
}
