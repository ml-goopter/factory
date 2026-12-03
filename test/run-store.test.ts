import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  PipelineResponseSchema,
  type PipelineResponse,
  type RunState,
} from '../src/contracts.js';
import {
  loadState,
  newRunId,
  saveResponse,
  saveState,
} from '../src/run-store.js';

const dirs: string[] = [];

async function tempRunsDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-runs-'));
  dirs.push(dir);
  return path.join(dir, 'runs');
}

after(async () => {
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

const finding = {
  id: 'F1',
  severity: 'blocking' as const,
  category: 'correctness' as const,
  file: 'src/a.ts',
  claim: 'claim',
  evidence: 'evidence',
};

function sampleState(runId: string): RunState {
  return {
    runId,
    request: {
      task: {
        id: 't1',
        title: 'Title',
        goal: 'Goal',
        acceptanceCriteria: ['works'],
        scope: {include: ['src/**']},
      },
      repo: {path: '/tmp/repo', baseRef: 'main'},
      limits: {maxRounds: 2},
    },
    worktreePath: `/tmp/work/${runId}`,
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    round: 1,
    step: 'review',
    implementationSessionId: 'session-1',
    rounds: [],
    spentUsd: 1.25,
    ledger: {
      open: [finding],
      nits: [{...finding, id: 'F2', severity: 'nit'}],
      nextId: 3,
    },
  };
}

void test('newRunId formats the UTC time and six hex chars', () => {
  const id = newRunId(new Date('2026-12-03T18:13:40Z'));
  assert.match(id, /^20261203T181340-[0-9a-f]{6}$/);
});

void test('newRunId defaults to now', () => {
  assert.match(newRunId(), /^\d{8}T\d{6}-[0-9a-f]{6}$/);
});

void test('saveState then loadState round-trips', async () => {
  const runsDir = await tempRunsDir();
  const state = sampleState('20261203T181340-abc123');
  await saveState(runsDir, state);
  assert.deepEqual(await loadState(runsDir, state.runId), state);
});

void test('saveState writes pretty JSON with a trailing newline', async () => {
  const runsDir = await tempRunsDir();
  const state = sampleState('r1');
  await saveState(runsDir, state);
  const text = await readFile(path.join(runsDir, 'r1', 'state.json'), 'utf8');
  assert.equal(text, JSON.stringify(state, null, 2) + '\n');
});

void test('saveState overwrites the previous state', async () => {
  const runsDir = await tempRunsDir();
  const state = sampleState('r1');
  await saveState(runsDir, state);
  const next: RunState = {...state, step: 'done', spentUsd: 2};
  await saveState(runsDir, next);
  assert.deepEqual(await loadState(runsDir, 'r1'), next);
});

void test('saveState leaves no temp file behind', async () => {
  const runsDir = await tempRunsDir();
  await saveState(runsDir, sampleState('r1'));
  await saveState(runsDir, sampleState('r1'));
  assert.deepEqual(await readdir(path.join(runsDir, 'r1')), ['state.json']);
});

void test('loadState of an unknown run throws not found', async () => {
  const runsDir = await tempRunsDir();
  await assert.rejects(loadState(runsDir, 'missing'), {
    message: 'Run missing not found',
  });
});

void test('loadState of a corrupt file throws the parse error', async () => {
  const runsDir = await tempRunsDir();
  await mkdir(path.join(runsDir, 'bad'), {recursive: true});
  await writeFile(path.join(runsDir, 'bad', 'state.json'), '{not json');
  await assert.rejects(loadState(runsDir, 'bad'), SyntaxError);
});

void test('loadState rejects a state without a ledger', async () => {
  const runsDir = await tempRunsDir();
  const rest: Partial<RunState> = sampleState('old');
  delete rest.ledger;
  await mkdir(path.join(runsDir, 'old'), {recursive: true});
  await writeFile(
    path.join(runsDir, 'old', 'state.json'),
    JSON.stringify(rest),
  );
  await assert.rejects(loadState(runsDir, 'old'), {name: 'ZodError'});
});

void test('loadState rejects a state without a baseCommit', async () => {
  const runsDir = await tempRunsDir();
  const rest: Partial<RunState> = sampleState('old');
  delete rest.baseCommit;
  await mkdir(path.join(runsDir, 'old'), {recursive: true});
  await writeFile(
    path.join(runsDir, 'old', 'state.json'),
    JSON.stringify(rest),
  );
  await assert.rejects(loadState(runsDir, 'old'), {name: 'ZodError'});
});

void test('loadState rejects an empty baseCommit', async () => {
  const runsDir = await tempRunsDir();
  await mkdir(path.join(runsDir, 'old'), {recursive: true});
  await writeFile(
    path.join(runsDir, 'old', 'state.json'),
    JSON.stringify({...sampleState('old'), baseCommit: ''}),
  );
  await assert.rejects(loadState(runsDir, 'old'), {name: 'ZodError'});
});

void test('saveResponse writes response.json atomically', async () => {
  const runsDir = await tempRunsDir();
  const response: PipelineResponse = {
    runId: 'r1',
    outcome: 'approved',
    branch: 'factory/t1',
    commit: 'abc1234',
    worktreePath: '/tmp/work/r1',
    openFindings: [],
    nits: [{...finding, id: 'F2', severity: 'nit'}],
    rounds: [],
    totalCostUsd: 3.5,
  };
  await saveResponse(runsDir, response);
  const file = path.join(runsDir, 'r1', 'response.json');
  const text = await readFile(file, 'utf8');
  assert.equal(text, JSON.stringify(response, null, 2) + '\n');
  assert.deepEqual(PipelineResponseSchema.parse(JSON.parse(text)), response);
  assert.deepEqual(await readdir(path.join(runsDir, 'r1')), ['response.json']);
});
