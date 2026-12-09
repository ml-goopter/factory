import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {answerBlockedRun, validateAnswer} from '../src/answer.js';
import type {
  PipelineRequest,
  PipelineResponse,
  RunState,
} from '../src/contracts.js';
import {NO_PROGRESS} from '../src/decide.js';
import {loadState} from '../src/run-store.js';

const dirs: string[] = [];

after(async () => {
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

const RUN_ID = '20261207T100000-abc123';
const NOW = new Date('2026-12-07T12:00:00.000Z');

async function tempRunsDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-answer-'));
  dirs.push(dir);
  return path.join(dir, 'runs');
}

function sampleRequest(
  limits: PipelineRequest['limits'] = {},
): PipelineRequest {
  return {
    task: {
      id: 't1',
      title: 'Title',
      goal: 'Goal',
      acceptanceCriteria: ['works'],
      scope: {include: ['src/**']},
    },
    repo: {path: '/tmp/repo', baseRef: 'main'},
    limits,
  };
}

const finding = {
  id: 'F1',
  severity: 'important' as const,
  category: 'correctness' as const,
  file: 'src/a.ts',
  claim: 'claim',
  evidence: 'evidence',
};

function blockedState(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: RUN_ID,
    request: sampleRequest(),
    worktreePath: `/tmp/work/${RUN_ID}`,
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    round: 3,
    step: 'done',
    implementationSessionId: 'impl-sess',
    rounds: [],
    spentUsd: 0.75,
    ledger: {open: [finding], nits: [], nextId: 2},
    error: NO_PROGRESS,
    ...overrides,
  };
}

function response(outcome: PipelineResponse['outcome']): PipelineResponse {
  return {
    runId: RUN_ID,
    outcome,
    branch: 'factory/t1',
    worktreePath: `/tmp/work/${RUN_ID}`,
    openFindings: [finding],
    nits: [],
    rounds: [],
    totalCostUsd: 0.75,
    ...(outcome === 'blocked' && {blockers: ['which name?']}),
  };
}

async function put(runsDir: string, name: string, value: unknown) {
  const dir = path.join(runsDir, RUN_ID);
  await mkdir(dir, {recursive: true});
  await writeFile(path.join(dir, name), JSON.stringify(value));
}

async function read(runsDir: string, name: string): Promise<string> {
  return readFile(path.join(runsDir, RUN_ID, name), 'utf8');
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

void test('validateAnswer trims and refuses empty answers', () => {
  assert.equal(validateAnswer('  x  '), 'x');
  assert.throws(() => validateAnswer(''), {
    message: 'answer must not be empty',
  });
  assert.throws(() => validateAnswer(' \n '), {
    message: 'answer must not be empty',
  });
});

void test('validateAnswer caps the answer at 16 KB of UTF-8', () => {
  assert.equal(validateAnswer('a'.repeat(16384)), 'a'.repeat(16384));
  assert.throws(() => validateAnswer('a'.repeat(16385)), {
    message: 'answer is larger than 16 KB (16385 bytes)',
  });
  assert.equal(validateAnswer('€'.repeat(5461)), '€'.repeat(5461));
  assert.throws(() => validateAnswer('€'.repeat(5462)), /16386 bytes/);
});

void test('answering a blocked run opens the next round and archives the response', async () => {
  const runsDir = await tempRunsDir();
  const state = blockedState();
  await put(runsDir, 'state.json', state);
  await put(runsDir, 'response.json', response('blocked'));
  const blockedText = await read(runsDir, 'response.json');
  const result = await answerBlockedRun(runsDir, RUN_ID, '  use X ', NOW);
  const saved = await loadState(runsDir, RUN_ID);
  assert.deepEqual(result, saved);
  assert.equal(saved.round, 4);
  assert.equal(saved.step, 'implementation');
  assert.equal('error' in saved, false);
  assert.deepEqual(saved.answers, [
    {round: 4, text: 'use X', at: NOW.toISOString()},
  ]);
  assert.equal(saved.implementationSessionId, state.implementationSessionId);
  assert.deepEqual(saved.ledger, state.ledger);
  assert.equal(saved.worktreePath, state.worktreePath);
  assert.equal(saved.spentUsd, state.spentUsd);
  assert.deepEqual(saved.request, state.request);
  const dir = path.join(runsDir, RUN_ID);
  assert.equal(await exists(path.join(dir, 'response.json')), false);
  assert.equal(
    await readFile(path.join(dir, 'history', 'response-1.json'), 'utf8'),
    blockedText,
  );
});

async function assertRefused(runsDir: string, message: string): Promise<void> {
  const stateBefore = await read(runsDir, 'state.json');
  const responsePath = path.join(runsDir, RUN_ID, 'response.json');
  const responseBefore = (await exists(responsePath))
    ? await readFile(responsePath, 'utf8')
    : undefined;
  await assert.rejects(answerBlockedRun(runsDir, RUN_ID, 'use X', NOW), {
    message,
  });
  assert.equal(await read(runsDir, 'state.json'), stateBefore);
  if (responseBefore === undefined) {
    assert.equal(await exists(responsePath), false);
  } else {
    assert.equal(await readFile(responsePath, 'utf8'), responseBefore);
  }
  assert.equal(await exists(path.join(runsDir, RUN_ID, 'history')), false);
}

void test('answering refuses a run that did not end blocked', async () => {
  for (const outcome of ['approved', 'error', 'budget_exceeded'] as const) {
    const runsDir = await tempRunsDir();
    await put(runsDir, 'state.json', blockedState({error: undefined}));
    await put(runsDir, 'response.json', response(outcome));
    await assertRefused(runsDir, `Run ${RUN_ID} did not stop as blocked`);
  }
});

void test('answering refuses a blocked response whose state is not done', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, 'state.json', blockedState({step: 'implementation'}));
  await put(runsDir, 'response.json', response('blocked'));
  await assertRefused(runsDir, `Run ${RUN_ID} did not stop as blocked`);
});

void test('answering refuses a done state without a response', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, 'state.json', blockedState());
  await assertRefused(runsDir, `Run ${RUN_ID} did not stop as blocked`);
});

void test('answering refuses a blocked run that spent its budget', async () => {
  const runsDir = await tempRunsDir();
  await put(
    runsDir,
    'state.json',
    blockedState({request: sampleRequest({maxBudgetUsd: 1}), spentUsd: 1}),
  );
  await put(runsDir, 'response.json', response('blocked'));
  await assertRefused(runsDir, `Run ${RUN_ID} has spent its budget`);
});

void test('answering a missing run says not found', async () => {
  const runsDir = await tempRunsDir();
  await assert.rejects(answerBlockedRun(runsDir, RUN_ID, 'use X', NOW), {
    message: `Run ${RUN_ID} not found`,
  });
});

void test('answering an empty answer refuses before reading the run', async () => {
  const runsDir = await tempRunsDir();
  await assert.rejects(answerBlockedRun(runsDir, RUN_ID, '   ', NOW), {
    message: 'answer must not be empty',
  });
});

void test('a second answer appends and archives the next response', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, 'state.json', blockedState());
  await put(runsDir, 'response.json', response('blocked'));
  const first = await answerBlockedRun(runsDir, RUN_ID, 'first', NOW);
  await put(runsDir, 'state.json', {...first, step: 'done'});
  await put(runsDir, 'response.json', response('blocked'));
  const later = new Date('2026-12-07T13:00:00.000Z');
  const second = await answerBlockedRun(runsDir, RUN_ID, 'second', later);
  assert.equal(second.round, 5);
  assert.deepEqual(second.answers?.at(-1), {
    round: 5,
    text: 'second',
    at: later.toISOString(),
  });
  assert.deepEqual(
    second.answers?.map(answer => answer.text),
    ['first', 'second'],
  );
  assert.equal(
    await exists(path.join(runsDir, RUN_ID, 'history', 'response-2.json')),
    true,
  );
});

void test('answering records who answered when given', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, 'state.json', blockedState());
  await put(runsDir, 'response.json', response('blocked'));
  const result = await answerBlockedRun(
    runsDir,
    RUN_ID,
    'use X',
    NOW,
    'session',
  );
  assert.deepEqual(result.answers, [
    {round: 4, text: 'use X', at: NOW.toISOString(), by: 'session'},
  ]);
  assert.deepEqual((await loadState(runsDir, RUN_ID)).answers, result.answers);
});

void test('an old answer without by still loads and is kept', async () => {
  const runsDir = await tempRunsDir();
  const old = {round: 3, text: 'old', at: '2026-12-06T00:00:00.000Z'};
  await put(runsDir, 'state.json', blockedState({answers: [old]}));
  await put(runsDir, 'response.json', response('blocked'));
  const result = await answerBlockedRun(runsDir, RUN_ID, 'new', NOW, 'user');
  assert.deepEqual(result.answers, [
    old,
    {round: 4, text: 'new', at: NOW.toISOString(), by: 'user'},
  ]);
});

void test('an old state without answers gets the answer list', async () => {
  const runsDir = await tempRunsDir();
  const state = blockedState();
  delete state.answers;
  await put(runsDir, 'state.json', state);
  await put(runsDir, 'response.json', response('blocked'));
  const result = await answerBlockedRun(runsDir, RUN_ID, 'use X', NOW);
  assert.deepEqual(result.answers, [
    {round: 4, text: 'use X', at: NOW.toISOString()},
  ]);
});
