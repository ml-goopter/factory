import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  PipelineResponseSchema,
  type PipelineRequest,
  type PipelineResponse,
  type RunState,
} from '../src/contracts.js';
import {
  archiveResponse,
  isRunId,
  loadRequest,
  loadState,
  newRunId,
  runDir,
  saveRequest,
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
  severity: 'important' as const,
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
      limits: {},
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
      nits: [{...finding, id: 'F2', severity: 'minor'}],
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
    nits: [{...finding, id: 'F2', severity: 'minor'}],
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

void test('isRunId accepts newRunId output and rejects ../x', () => {
  assert.equal(isRunId(newRunId()), true);
  assert.equal(isRunId('20261203T101010-abcdef'), true);
  assert.equal(isRunId('../x'), false);
  assert.equal(isRunId('20261203T101010-abcdef/..'), false);
  assert.equal(isRunId('20261203T101010-ABCDEF'), false);
});

void test('runDir joins the runs dir and the run id', () => {
  assert.equal(runDir('/tmp/runs', 'r1'), path.join('/tmp/runs', 'r1'));
});

function sampleRequest(): PipelineRequest {
  return sampleState('r1').request;
}

void test('saveRequest writes once and leaves an identical file alone', async () => {
  const runsDir = await tempRunsDir();
  const request = sampleRequest();
  await saveRequest(runsDir, 'r1', request);
  const file = path.join(runsDir, 'r1', 'request.json');
  const text = await readFile(file, 'utf8');
  assert.equal(text, JSON.stringify(request, null, 2) + '\n');
  const before = (await stat(file)).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 20));
  await saveRequest(runsDir, 'r1', JSON.parse(text) as PipelineRequest);
  assert.equal((await stat(file)).mtimeMs, before);
  assert.deepEqual(await readdir(path.join(runsDir, 'r1')), ['request.json']);
});

void test('saveRequest treats reformatted identical JSON as identical', async () => {
  const runsDir = await tempRunsDir();
  const request = sampleRequest();
  await mkdir(path.join(runsDir, 'r1'), {recursive: true});
  const file = path.join(runsDir, 'r1', 'request.json');
  await writeFile(file, JSON.stringify(request));
  await saveRequest(runsDir, 'r1', request);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(request));
});

void test('saveRequest accepts an existing request that only adds the ignored maxRounds', async () => {
  const runsDir = await tempRunsDir();
  const request = sampleRequest();
  await mkdir(path.join(runsDir, 'r1'), {recursive: true});
  const file = path.join(runsDir, 'r1', 'request.json');
  const saved =
    JSON.stringify(
      {...request, limits: {...request.limits, maxRounds: 3}},
      null,
      2,
    ) + '\n';
  await writeFile(file, saved);
  await saveRequest(runsDir, 'r1', request);
  assert.equal(await readFile(file, 'utf8'), saved);
});

void test('saveRequest refuses a different existing request', async () => {
  const runsDir = await tempRunsDir();
  const request = sampleRequest();
  await saveRequest(runsDir, 'r1', request);
  const other = {...request, task: {...request.task, goal: 'Other'}};
  await assert.rejects(saveRequest(runsDir, 'r1', other), {
    message: 'Run r1 already has a different request',
  });
  assert.deepEqual(await loadRequest(runsDir, 'r1'), request);
});

void test('loadRequest returns undefined when request.json is missing', async () => {
  const runsDir = await tempRunsDir();
  assert.equal(await loadRequest(runsDir, 'r1'), undefined);
});

void test('loadRequest throws on a corrupt file', async () => {
  const runsDir = await tempRunsDir();
  await mkdir(path.join(runsDir, 'bad'), {recursive: true});
  await writeFile(path.join(runsDir, 'bad', 'request.json'), '{not json');
  await assert.rejects(loadRequest(runsDir, 'bad'), SyntaxError);
});

function sampleResponse(
  outcome: PipelineResponse['outcome'],
): PipelineResponse {
  return {
    runId: 'r1',
    outcome,
    branch: 'factory/t1',
    worktreePath: '/tmp/work/r1',
    openFindings: [],
    nits: [],
    rounds: [],
    totalCostUsd: 1,
  };
}

void test('archiveResponse numbers history files', async () => {
  const runsDir = await tempRunsDir();
  assert.equal(await archiveResponse(runsDir, 'r1'), undefined);
  assert.equal(await stat(runsDir).catch(() => undefined), undefined);
  const history = path.join(runsDir, 'r1', 'history');
  await saveResponse(runsDir, sampleResponse('error'));
  assert.equal(
    await archiveResponse(runsDir, 'r1'),
    path.join(history, 'response-1.json'),
  );
  await saveResponse(runsDir, sampleResponse('blocked'));
  assert.equal(
    await archiveResponse(runsDir, 'r1'),
    path.join(history, 'response-2.json'),
  );
  assert.deepEqual(await readdir(path.join(runsDir, 'r1')), ['history']);
  assert.deepEqual((await readdir(history)).sort(), [
    'response-1.json',
    'response-2.json',
  ]);
  const second = JSON.parse(
    await readFile(path.join(history, 'response-2.json'), 'utf8'),
  ) as PipelineResponse;
  assert.equal(second.outcome, 'blocked');
  assert.equal(await archiveResponse(runsDir, 'r1'), undefined);
});

void test('archiveResponse continues after the highest existing number', async () => {
  const runsDir = await tempRunsDir();
  const history = path.join(runsDir, 'r1', 'history');
  await mkdir(history, {recursive: true});
  await writeFile(path.join(history, 'response-9.json'), '{}');
  await writeFile(path.join(history, 'response-10.json'), '{}');
  await writeFile(path.join(history, 'notes.txt'), '');
  await saveResponse(runsDir, sampleResponse('error'));
  assert.equal(
    await archiveResponse(runsDir, 'r1'),
    path.join(history, 'response-11.json'),
  );
});
