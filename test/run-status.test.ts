import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {
  PipelineRequest,
  PipelineResponse,
  RunState,
} from '../src/contracts.js';
import {
  acquireRunLock,
  processStartTime,
  releaseRunLockSync,
} from '../src/run-lock.js';
import {countLiveRuns, listRuns, readRunStatus} from '../src/run-status.js';

const dirs: string[] = [];

async function tempRunsDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-status-'));
  dirs.push(dir);
  const runs = path.join(dir, 'runs');
  await mkdir(runs, {recursive: true});
  return runs;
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
const nit = {...finding, id: 'F2', severity: 'minor' as const};

function sampleRequest(title = 'Title'): PipelineRequest {
  return {
    task: {
      id: 't1',
      title,
      goal: 'Goal',
      acceptanceCriteria: ['works'],
      scope: {include: ['src/**']},
    },
    repo: {path: '/tmp/repo', baseRef: 'main'},
    limits: {},
  };
}

function sampleState(runId: string, step: RunState['step']): RunState {
  return {
    runId,
    request: sampleRequest('From state'),
    worktreePath: `/tmp/work/${runId}`,
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    round: 2,
    step,
    rounds: [],
    spentUsd: 1.5,
    ledger: {open: [finding], nits: [nit], nextId: 3},
  };
}

function sampleResponse(
  runId: string,
  outcome: PipelineResponse['outcome'],
): PipelineResponse {
  return {
    runId,
    outcome,
    branch: `factory/${runId}`,
    worktreePath: `/tmp/work/${runId}`,
    openFindings: [],
    nits: [nit, {...nit, id: 'F3'}],
    rounds: [],
    totalCostUsd: 3.25,
  };
}

async function put(
  runsDir: string,
  runId: string,
  name: string,
  value: unknown,
): Promise<string> {
  const dir = path.join(runsDir, runId);
  await mkdir(dir, {recursive: true});
  const file = path.join(dir, name);
  await writeFile(
    file,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
  return file;
}

async function setMtime(file: string, seconds: number): Promise<void> {
  const time = new Date(seconds * 1000);
  await utimes(file, time, time);
}

const ID_A = '20261203T100000-aaaaaa';
const ID_B = '20261203T110000-bbbbbb';
const ID_C = '20261203T120000-cccccc';

void test('running with no state.json reports starting', async () => {
  const runsDir = await tempRunsDir();
  await acquireRunLock(runsDir, ID_A);
  try {
    const status = await readRunStatus(runsDir, ID_A);
    assert.equal(status.status, 'running');
    assert.equal(status.step, 'starting');
    assert.equal(status.resumable, false);
    assert.deepEqual(status.openFindings, []);
    assert.equal(status.nits, 0);
  } finally {
    releaseRunLockSync(runsDir, ID_A);
  }
});

void test('running with an old response.json hides the old outcome', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'implementation'));
  await put(runsDir, ID_A, 'response.json', sampleResponse(ID_A, 'max_rounds'));
  await acquireRunLock(runsDir, ID_A);
  try {
    const status = await readRunStatus(runsDir, ID_A);
    assert.equal(status.status, 'running');
    assert.equal(status.step, 'implementation');
    assert.equal(status.outcome, undefined);
    assert.equal(status.round, 2);
    assert.equal(status.spentUsd, 1.5);
    assert.deepEqual(status.openFindings, [finding]);
    assert.equal(status.nits, 1);
  } finally {
    releaseRunLockSync(runsDir, ID_A);
  }
});

void test('finished approved is not resumable', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'done'));
  await put(runsDir, ID_A, 'response.json', sampleResponse(ID_A, 'approved'));
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'finished');
  assert.equal(status.outcome, 'approved');
  assert.equal(status.resumable, false);
  assert.equal(status.spentUsd, 3.25);
  assert.deepEqual(status.openFindings, []);
  assert.equal(status.nits, 2);
});

void test('finished blocked reports blockers', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'done'));
  await put(runsDir, ID_A, 'response.json', {
    ...sampleResponse(ID_A, 'blocked'),
    blockers: ['need X'],
  });
  await put(runsDir, ID_B, 'state.json', sampleState(ID_B, 'done'));
  await put(runsDir, ID_B, 'response.json', sampleResponse(ID_B, 'approved'));
  const blocked = await readRunStatus(runsDir, ID_A);
  assert.equal(blocked.outcome, 'blocked');
  assert.deepEqual(blocked.blockers, ['need X']);
  const approved = await readRunStatus(runsDir, ID_B);
  assert.equal(approved.outcome, 'approved');
  assert.equal('blockers' in approved, false);
});

void test('blockers include open critical and important findings, critical first', async () => {
  const runsDir = await tempRunsDir();
  const critical = {
    ...finding,
    id: 'F4',
    severity: 'critical' as const,
    line: 7,
  };
  const open = [finding, critical];
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'done'));
  await put(runsDir, ID_A, 'response.json', {
    ...sampleResponse(ID_A, 'blocked'),
    openFindings: open,
    blockers: ['need X', 'F1 (important) src/a.ts: claim'],
  });
  await put(runsDir, ID_B, 'state.json', sampleState(ID_B, 'done'));
  await put(runsDir, ID_B, 'response.json', {
    ...sampleResponse(ID_B, 'budget_exceeded'),
    openFindings: open,
  });
  await put(runsDir, ID_C, 'state.json', {
    ...sampleState(ID_C, 'review'),
    ledger: {open, nits: [nit], nextId: 5},
  });
  const expected = [
    'F4 (critical) src/a.ts:7: claim',
    'F1 (important) src/a.ts: claim',
  ];
  assert.deepEqual((await readRunStatus(runsDir, ID_A)).blockers, [
    'need X',
    ...expected,
  ]);
  assert.deepEqual((await readRunStatus(runsDir, ID_B)).blockers, expected);
  const stopped = await readRunStatus(runsDir, ID_C);
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.blockers, expected);
});

void test('legacy blocking and nit findings load as important and minor', async () => {
  const runsDir = await tempRunsDir();
  const legacyOpen = {...finding, severity: 'blocking'};
  const legacyNit = {...nit, severity: 'nit'};
  await put(runsDir, ID_A, 'state.json', {
    ...sampleState(ID_A, 'review'),
    ledger: {open: [legacyOpen], nits: [legacyNit], nextId: 3},
  });
  await put(runsDir, ID_B, 'state.json', sampleState(ID_B, 'done'));
  await put(runsDir, ID_B, 'response.json', {
    ...sampleResponse(ID_B, 'max_rounds'),
    openFindings: [legacyOpen],
    nits: [legacyNit],
  });
  const stopped = await readRunStatus(runsDir, ID_A);
  assert.deepEqual(stopped.openFindings, [finding]);
  assert.equal(stopped.nits, 1);
  assert.deepEqual(stopped.blockers, ['F1 (important) src/a.ts: claim']);
  const finished = await readRunStatus(runsDir, ID_B);
  assert.deepEqual(finished.openFindings, [finding]);
  assert.deepEqual(finished.blockers, ['F1 (important) src/a.ts: claim']);
});

void test('finished budget_exceeded with state at review is resumable', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'review'));
  await put(
    runsDir,
    ID_A,
    'response.json',
    sampleResponse(ID_A, 'budget_exceeded'),
  );
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'finished');
  assert.equal(status.outcome, 'budget_exceeded');
  assert.equal(status.resumable, true);
});

void test('finished without state.json is not resumable', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'response.json', {
    ...sampleResponse(ID_A, 'error'),
    error: 'setup failed',
  });
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'finished');
  assert.equal(status.error, 'setup failed');
  assert.equal(status.resumable, false);
});

void test('stale pid file with state at review is stopped', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'review'));
  await put(runsDir, ID_A, 'pid', {
    pid: process.pid,
    runId: ID_A,
    processStart: 'Mon Jan  1 00:00:00 2001',
  });
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'stopped');
  assert.equal(status.step, 'review');
  assert.equal(status.resumable, true);
  assert.deepEqual(status.openFindings, [finding]);
  assert.equal(status.nits, 1);
  assert.equal(await countLiveRuns(runsDir), 0);
});

void test('cancelled.json newer than state.json is cancelled', async () => {
  const runsDir = await tempRunsDir();
  const state = await put(
    runsDir,
    ID_A,
    'state.json',
    sampleState(ID_A, 'static_check'),
  );
  const cancelled = await put(runsDir, ID_A, 'cancelled.json', {});
  await setMtime(state, 1_000_000);
  await setMtime(cancelled, 2_000_000);
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'cancelled');
  assert.equal(status.resumable, true);
});

void test('cancelled.json older than state.json is stopped', async () => {
  const runsDir = await tempRunsDir();
  const state = await put(
    runsDir,
    ID_A,
    'state.json',
    sampleState(ID_A, 'static_check'),
  );
  const cancelled = await put(runsDir, ID_A, 'cancelled.json', {});
  await setMtime(state, 2_000_000);
  await setMtime(cancelled, 1_000_000);
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'stopped');
});

void test('only request and log is failed_to_start with a log tail', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest());
  const lines = Array.from({length: 30}, (_, i) => `line ${i + 1}`);
  await put(runsDir, ID_A, 'log.txt', lines.join('\n') + '\n');
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'failed_to_start');
  assert.equal(status.resumable, false);
  assert.equal(status.step, undefined);
  assert.equal(status.logTail, lines.slice(10).join('\n'));
  assert.ok(status.logTail?.endsWith('line 30'));
});

void test('failed_to_start without a log has no log tail', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest());
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'failed_to_start');
  assert.equal(status.logTail, undefined);
});

void test('unknown and invalid ids are not found', async () => {
  const runsDir = await tempRunsDir();
  await assert.rejects(readRunStatus(runsDir, ID_A), {
    message: `Run ${ID_A} not found`,
  });
  await assert.rejects(readRunStatus(runsDir, '../x'), {
    message: 'Run ../x not found',
  });
});

void test('corrupt state.json rethrows from readRunStatus', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', '{not json');
  await assert.rejects(readRunStatus(runsDir, ID_A), SyntaxError);
});

void test('listRuns orders newest first, applies limit and fills titles', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest('First'));
  await put(runsDir, ID_B, 'state.json', sampleState(ID_B, 'review'));
  await put(runsDir, ID_C, 'request.json', sampleRequest('Third'));
  await put(runsDir, ID_C, 'state.json', sampleState(ID_C, 'done'));
  await put(runsDir, ID_C, 'response.json', sampleResponse(ID_C, 'approved'));
  await mkdir(path.join(runsDir, 'not-a-run'));
  const runs = await listRuns(runsDir, 10);
  assert.deepEqual(runs, [
    {
      runId: ID_C,
      taskId: 't1',
      title: 'Third',
      status: 'finished',
      step: 'done',
      outcome: 'approved',
    },
    {
      runId: ID_B,
      taskId: 't1',
      title: 'From state',
      status: 'stopped',
      step: 'review',
    },
    {runId: ID_A, taskId: 't1', title: 'First', status: 'failed_to_start'},
  ]);
  const limited = await listRuns(runsDir, 2);
  assert.deepEqual(
    limited.map(run => run.runId),
    [ID_C, ID_B],
  );
});

void test('listRuns reports a corrupt run as failed_to_start', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest('Broken'));
  await put(runsDir, ID_A, 'state.json', '{not json');
  await put(runsDir, ID_B, 'response.json', '{"runId": 1}');
  const runs = await listRuns(runsDir, 10);
  assert.deepEqual(runs, [
    {runId: ID_B, status: 'failed_to_start'},
    {runId: ID_A, taskId: 't1', title: 'Broken', status: 'failed_to_start'},
  ]);
});

void test('listRuns of a missing runs folder is empty', async () => {
  const runsDir = await tempRunsDir();
  assert.deepEqual(await listRuns(path.join(runsDir, 'nope'), 10), []);
  assert.equal(await countLiveRuns(path.join(runsDir, 'nope')), 0);
});

void test('countLiveRuns counts only live locks', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_B, 'pid', {
    pid: process.pid,
    runId: ID_B,
    processStart: 'Mon Jan  1 00:00:00 2001',
  });
  await put(runsDir, ID_C, 'request.json', sampleRequest());
  await acquireRunLock(runsDir, ID_A);
  try {
    assert.equal(await countLiveRuns(runsDir), 1);
  } finally {
    releaseRunLockSync(runsDir, ID_A);
  }
  assert.equal(await countLiveRuns(runsDir), 0);
});

async function putSpawned(
  runsDir: string,
  runId: string,
  pid: number,
  processStart?: string,
): Promise<void> {
  const start = processStart ?? (await processStartTime(pid));
  assert.ok(start);
  await put(runsDir, runId, 'spawned.json', {
    pid,
    processStart: start,
    at: new Date().toISOString(),
  });
}

void test('a just-spawned run with no lock and no state is running and starting', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest());
  await putSpawned(runsDir, ID_A, process.pid);
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'running');
  assert.equal(status.step, 'starting');
  assert.equal(status.resumable, false);
});

void test('a just-spawned resume reports the state step and hides no outcome', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', sampleState(ID_A, 'review'));
  await putSpawned(runsDir, ID_A, process.pid);
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.status, 'running');
  assert.equal(status.step, 'review');
  assert.equal(status.outcome, undefined);
  assert.equal(status.resumable, false);
});

void test('a spawned.json with a dead pid or another start time is ignored', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'request.json', sampleRequest());
  await putSpawned(runsDir, ID_A, process.pid, 'Mon Jan  1 00:00:00 2001');
  await put(runsDir, ID_B, 'state.json', sampleState(ID_B, 'review'));
  await put(runsDir, ID_B, 'spawned.json', {
    pid: 99999999,
    processStart: 'Mon Jan  1 00:00:00 2001',
    at: new Date().toISOString(),
  });
  assert.equal((await readRunStatus(runsDir, ID_A)).status, 'failed_to_start');
  assert.equal((await readRunStatus(runsDir, ID_B)).status, 'stopped');
  assert.equal(await countLiveRuns(runsDir), 0);
});

void test('countLiveRuns counts a live spawned.json and a run with both once', async () => {
  const runsDir = await tempRunsDir();
  await putSpawned(runsDir, ID_A, process.pid);
  await putSpawned(runsDir, ID_B, process.pid);
  await acquireRunLock(runsDir, ID_B);
  try {
    assert.equal(await countLiveRuns(runsDir), 2);
  } finally {
    releaseRunLockSync(runsDir, ID_B);
  }
});

function checkStep(
  round: number,
  outcomes: RunState['rounds'][number]['staticCheck']['response']['outcomes'],
) {
  return {
    request: {
      worktreePath: '/tmp/work',
      baseRef: 'main',
      round,
      checks: [],
      scope: {include: ['src/**']},
    },
    response: {
      passed: outcomes.every(outcome => outcome.exitCode === 0),
      changes: {files: [], diff: '', outOfScope: []},
      outcomes,
    },
  };
}

function outcome(name: string, exitCode: number, durationMs: number) {
  return {name, command: name, exitCode, outputTail: '', durationMs};
}

function sampleRound(
  round: number,
  outcomes: RunState['rounds'][number]['staticCheck']['response']['outcomes'],
): RunState['rounds'][number] {
  return {
    round,
    implementation: {
      request: {
        task: sampleRequest().task,
        round,
        findingsToAddress: [],
        failedChecks: [],
      },
      response: {
        status: 'complete',
        summary: 'done',
        responses: [],
        testsRun: [],
        blockers: [],
      },
      sessionId: 's1',
      costUsd: 0.5,
    },
    staticCheck: checkStep(round, outcomes),
  };
}

void test('lastTests reports the latest check step with a tests outcome', async () => {
  const runsDir = await tempRunsDir();
  const first = sampleRound(1, [
    outcome('lint', 0, 10),
    outcome('tests', 1, 4000),
  ]);
  const second = sampleRound(2, [outcome('lint', 0, 10)]);
  second.staticRetry = {
    implementation: second.implementation,
    staticCheck: checkStep(2, [
      outcome('lint', 0, 10),
      outcome('tests', 0, 5000),
    ]),
  };
  const third = sampleRound(3, [outcome('lint', 1, 10)]);
  await put(runsDir, ID_A, 'state.json', {
    ...sampleState(ID_A, 'review'),
    rounds: [first, second, third],
  });
  const stopped = await readRunStatus(runsDir, ID_A);
  assert.deepEqual(stopped.lastTests, {
    round: 2,
    passed: true,
    durationMs: 5000,
  });
  await put(runsDir, ID_B, 'state.json', {
    ...sampleState(ID_B, 'done'),
    rounds: [first],
  });
  await put(runsDir, ID_B, 'response.json', {
    ...sampleResponse(ID_B, 'max_rounds'),
    rounds: [first],
  });
  const finished = await readRunStatus(runsDir, ID_B);
  assert.deepEqual(finished.lastTests, {
    round: 1,
    passed: false,
    durationMs: 4000,
  });
});

void test('lastTests is absent when no check step ran tests', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', {
    ...sampleState(ID_A, 'review'),
    rounds: [sampleRound(1, [outcome('lint', 0, 10)])],
  });
  const status = await readRunStatus(runsDir, ID_A);
  assert.equal(status.lastTests, undefined);
  assert.ok(!('lastTests' in status));
});

void test('subagents sums implementation and static retry counts', async () => {
  const runsDir = await tempRunsDir();
  const first = sampleRound(1, [outcome('lint', 1, 10)]);
  first.implementation = {...first.implementation, subagents: 2};
  first.staticRetry = {
    implementation: {...first.implementation, subagents: 1},
    staticCheck: checkStep(1, [outcome('lint', 0, 10)]),
  };
  const second = sampleRound(2, [outcome('lint', 0, 10)]);
  await put(runsDir, ID_A, 'state.json', {
    ...sampleState(ID_A, 'review'),
    rounds: [first, second],
  });
  assert.equal((await readRunStatus(runsDir, ID_A)).subagents, 3);
  await put(runsDir, ID_B, 'state.json', {
    ...sampleState(ID_B, 'done'),
    rounds: [first, second],
  });
  await put(runsDir, ID_B, 'response.json', {
    ...sampleResponse(ID_B, 'approved'),
    rounds: [second],
  });
  const finished = await readRunStatus(runsDir, ID_B);
  assert.ok(!('subagents' in finished));
  await put(runsDir, ID_C, 'state.json', {
    ...sampleState(ID_C, 'done'),
    rounds: [second],
  });
  await put(runsDir, ID_C, 'response.json', {
    ...sampleResponse(ID_C, 'approved'),
    rounds: [first, second],
  });
  assert.equal((await readRunStatus(runsDir, ID_C)).subagents, 3);
});

void test('a run without subagents has no subagents key', async () => {
  const runsDir = await tempRunsDir();
  await put(runsDir, ID_A, 'state.json', {
    ...sampleState(ID_A, 'review'),
    rounds: [sampleRound(1, [outcome('lint', 0, 10)])],
  });
  const status = await readRunStatus(runsDir, ID_A);
  assert.ok(!('subagents' in status));
});
