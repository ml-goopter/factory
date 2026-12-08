import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import type {
  PipelineRequest,
  PipelineResponse,
  RunState,
} from '../src/contracts.js';
import {
  createFactoryServer,
  defaultSpawner,
  waitCommand,
} from '../src/mcp-server.js';
import type {HealthReport} from '../src/health.js';
import type {McpDeps} from '../src/mcp-server.js';
import {lockPath, processStartTime} from '../src/run-lock.js';
import {addLinkedWorktree, makeTempRepo} from './helpers/temp-repo.js';

const dirs: string[] = [];
const children: number[] = [];

after(async () => {
  for (const pid of children) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

const RUN_ID = '20261203T120000-abc123';

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-mcp-'));
  dirs.push(home);
  await mkdir(path.join(home, 'runs'));
  return home;
}

function sampleRequest(repoPath = '/tmp/repo'): PipelineRequest {
  return {
    task: {
      id: 't1',
      title: 'Title',
      goal: 'Goal',
      acceptanceCriteria: ['works'],
      scope: {include: ['src/**']},
    },
    repo: {path: repoPath, baseRef: 'main'},
    limits: {},
  };
}

function sampleState(runId: string, step: RunState['step']): RunState {
  return {
    runId,
    request: sampleRequest(),
    worktreePath: `/tmp/work/${runId}`,
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    round: 1,
    step,
    rounds: [],
    spentUsd: 0.5,
    ledger: {open: [], nits: [], nextId: 1},
  };
}

function sampleResponse(runId: string): PipelineResponse {
  return {
    runId,
    outcome: 'approved',
    branch: 'factory/t1',
    worktreePath: `/tmp/work/${runId}`,
    openFindings: [],
    nits: [],
    rounds: [],
    totalCostUsd: 1,
  };
}

interface SpawnCall {
  args: string[];
  logFile: string;
}

async function connect(
  home: string,
  overrides: Partial<McpDeps> = {},
): Promise<{client: Client; calls: SpawnCall[]}> {
  const calls: SpawnCall[] = [];
  const server = createFactoryServer({
    factoryHome: home,
    maxRuns: 20,
    spawn: (args, logFile) => {
      calls.push({args, logFile});
      return process.pid;
    },
    ...overrides,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {client, calls};
}

interface ToolResult {
  isError?: boolean;
  content: Array<{type: string; text?: string}>;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await client.callTool({name, arguments: args})) as ToolResult;
}

function text(result: ToolResult): string {
  return result.content.map(part => part.text ?? '').join('');
}

function json(result: ToolResult): unknown {
  assert.notEqual(result.isError, true, text(result));
  return JSON.parse(text(result));
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function writeRunFile(
  home: string,
  runId: string,
  name: string,
  value: unknown,
): Promise<void> {
  const dir = path.join(home, 'runs', runId);
  await mkdir(dir, {recursive: true});
  await writeFile(path.join(dir, name), JSON.stringify(value));
}

async function writeLock(home: string, runId: string, pid: number) {
  const processStart = await processStartTime(pid);
  assert.ok(processStart);
  const file = lockPath(path.join(home, 'runs'), runId);
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, JSON.stringify({pid, runId, processStart}));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnGroup(script: string): number {
  const child = spawn('sh', ['-c', script], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  assert.ok(child.pid);
  children.push(child.pid);
  return child.pid;
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

void test('tools/list returns the nine tool names', async () => {
  const {client} = await connect(await makeHome());
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'cancel_pipeline',
    'factory_health',
    'get_repo_profile',
    'list_runs',
    'pipeline_result',
    'pipeline_status',
    'resume_pipeline',
    'save_repo_profile',
    'start_pipeline',
  ]);
});

void test('factory_health returns the shared checks as JSON', async () => {
  const report: HealthReport = {
    ok: false,
    checks: [
      {name: 'node', ok: true, level: 'error', detail: 'Node v22.3.0'},
      {
        name: 'git',
        ok: false,
        level: 'error',
        detail: 'git not found on PATH',
        fix: 'Install git.',
      },
    ],
  };
  const {client} = await connect(await makeHome(), {
    checkHealth: async () => report,
  });
  const {tools} = await client.listTools();
  const health = tools.find(tool => tool.name === 'factory_health');
  assert.deepEqual(Object.keys(health?.inputSchema.properties ?? {}), []);
  assert.deepEqual(json(await call(client, 'factory_health', {})), report);
});

void test('factory_health runs the real checks by default', async () => {
  const {client} = await connect(await makeHome());
  const result = json(await call(client, 'factory_health', {})) as HealthReport;
  assert.equal(typeof result.ok, 'boolean');
  assert.deepEqual(
    result.checks.map(check => check.name),
    ['node', 'build', 'factory-home', 'claude-login', 'git', 'claude-cli'],
  );
});

void test('start_pipeline publishes the request schema', async () => {
  const {client} = await connect(await makeHome());
  const {tools} = await client.listTools();
  const start = tools.find(tool => tool.name === 'start_pipeline');
  const request = (
    start?.inputSchema.properties as Record<
      string,
      {
        properties?: Record<
          string,
          {properties?: Record<string, unknown>; required?: string[]}
        >;
      }
    >
  ).request;
  assert.ok(request.properties?.task);
  assert.ok(request.properties?.repo);
  assert.deepEqual(Object.keys(request.properties?.limits.properties ?? {}), [
    'maxBudgetUsd',
  ]);
  assert.deepEqual(start?.inputSchema.required, ['request']);
});

void test('start_pipeline writes request.json and spawns run with --run-id', async () => {
  const home = await makeHome();
  const {client, calls} = await connect(home);
  const request = sampleRequest();
  const result = json(await call(client, 'start_pipeline', {request})) as {
    runId: string;
    branch: string;
    worktreePath: string;
  };
  assert.match(result.runId, /^\d{8}T\d{6}-[0-9a-f]{6}$/);
  assert.equal(result.branch, 'factory/t1');
  assert.equal(result.worktreePath, path.join(home, 'work', result.runId));
  const dir = path.join(home, 'runs', result.runId);
  const requestFile = path.join(dir, 'request.json');
  assert.deepEqual(JSON.parse(await readFile(requestFile, 'utf8')), request);
  assert.deepEqual(calls, [
    {
      args: ['run', requestFile, '--run-id', result.runId],
      logFile: path.join(dir, 'log.txt'),
    },
  ]);
  const spawned = JSON.parse(
    await readFile(path.join(dir, 'spawned.json'), 'utf8'),
  ) as {pid: number; processStart: string; at: string};
  assert.equal(spawned.pid, process.pid);
  assert.equal(spawned.processStart, await processStartTime(process.pid));
  assert.ok(!Number.isNaN(Date.parse(spawned.at)));
});

void test('parallel start_pipeline calls at cap 1 start exactly one run', async () => {
  const home = await makeHome();
  let spawned = 0;
  const {client} = await connect(home, {
    maxRuns: 1,
    spawn: () => {
      spawned += 1;
      return spawnGroup('sleep 30');
    },
  });
  const results = await Promise.all([
    call(client, 'start_pipeline', {request: sampleRequest()}),
    call(client, 'start_pipeline', {request: sampleRequest()}),
  ]);
  const refused = results.filter(result => result.isError === true);
  assert.equal(refused.length, 1);
  assert.equal(text(refused[0]), 'Too many runs (1 running, cap 1)');
  assert.equal(spawned, 1);
  const status = json(
    await call(client, 'pipeline_status', {
      runId: (json(results.find(r => r.isError !== true)!) as {runId: string})
        .runId,
    }),
  ) as {status: string; step: string};
  assert.equal(status.status, 'running');
  assert.equal(status.step, 'starting');
});

void test('start_pipeline rejects an invalid request and creates no run folder', async () => {
  const home = await makeHome();
  const {client, calls} = await connect(home);
  const result = await call(client, 'start_pipeline', {
    request: {task: {id: 't1'}},
  });
  assert.equal(result.isError, true);
  assert.match(text(result), /Input validation error/);
  assert.match(text(result), /repo/);
  assert.match(text(result), /acceptanceCriteria/);
  assert.deepEqual(await readdir(path.join(home, 'runs')), []);
  assert.equal(calls.length, 0);
});

void test('start_pipeline rejects a relative repo.path', async () => {
  const home = await makeHome();
  const {client, calls} = await connect(home);
  const result = await call(client, 'start_pipeline', {
    request: sampleRequest('repos/app'),
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'repo.path must be absolute');
  assert.deepEqual(await readdir(path.join(home, 'runs')), []);
  assert.equal(calls.length, 0);
});

void test('start_pipeline refuses at the cap', async () => {
  const home = await makeHome();
  await writeLock(home, RUN_ID, process.pid);
  const {client, calls} = await connect(home, {maxRuns: 1});
  const result = await call(client, 'start_pipeline', {
    request: sampleRequest(),
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'Too many runs (1 running, cap 1)');
  assert.equal(calls.length, 0);
});

void test('pipeline_status reports starting for a new run', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'request.json', sampleRequest());
  await writeLock(home, RUN_ID, process.pid);
  const {client} = await connect(home);
  const status = json(
    await call(client, 'pipeline_status', {runId: RUN_ID}),
  ) as {status: string; step: string};
  assert.equal(status.status, 'running');
  assert.equal(status.step, 'starting');
});

void test('pipeline_status rejects an invalid run id', async () => {
  const {client} = await connect(await makeHome());
  const result = await call(client, 'pipeline_status', {runId: '../etc'});
  assert.equal(result.isError, true);
  assert.equal(text(result), 'Run ../etc not found');
});

void test('pipeline_result refuses an unfinished run', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const {client} = await connect(home);
  const result = await call(client, 'pipeline_result', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} has not finished`);
});

void test('pipeline_result returns response.json for a finished one', async () => {
  const home = await makeHome();
  const response = sampleResponse(RUN_ID);
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'done'));
  await writeRunFile(home, RUN_ID, 'response.json', response);
  const {client} = await connect(home);
  assert.deepEqual(
    json(await call(client, 'pipeline_result', {runId: RUN_ID})),
    response,
  );
});

void test('cancel_pipeline on a run that is not running errors', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const {client} = await connect(home);
  const result = await call(client, 'cancel_pipeline', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} is not running`);
  assert.equal(
    await exists(path.join(home, 'runs', RUN_ID, 'cancelled.json')),
    false,
  );
});

void test('cancel_pipeline signals the process group', async () => {
  const home = await makeHome();
  const pid = spawnGroup('sleep 30');
  await writeLock(home, RUN_ID, pid);
  const {client} = await connect(home);
  assert.deepEqual(
    json(await call(client, 'cancel_pipeline', {runId: RUN_ID})),
    {runId: RUN_ID, cancelled: true},
  );
  assert.equal(await waitGone(pid, 2000), true);
  const cancelled = JSON.parse(
    await readFile(path.join(home, 'runs', RUN_ID, 'cancelled.json'), 'utf8'),
  ) as {at: string};
  assert.ok(!Number.isNaN(Date.parse(cancelled.at)));
});

void test('cancel_pipeline signals the pid when it does not lead a group', async () => {
  const home = await makeHome();
  const leader = spawnGroup('sleep 30 & echo $! ; wait');
  const pid = await new Promise<number>((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const poll = () => {
      execFile('pgrep', ['-P', String(leader), 'sleep'], (error, stdout) => {
        const found = Number(stdout.trim().split('\n')[0]);
        if (!error && found > 0) return resolve(found);
        if (Date.now() > deadline) return reject(new Error('no child'));
        setTimeout(poll, 50);
      });
    };
    poll();
  });
  await writeLock(home, RUN_ID, pid);
  const {client} = await connect(home);
  json(await call(client, 'cancel_pipeline', {runId: RUN_ID}));
  assert.equal(await waitGone(pid, 2000), true);
});

async function writeSpawned(home: string, runId: string, pid: number) {
  const processStart = await processStartTime(pid);
  assert.ok(processStart);
  await writeRunFile(home, runId, 'spawned.json', {
    pid,
    processStart,
    at: new Date().toISOString(),
  });
}

void test('cancel_pipeline signals a spawned run that has no lock yet', async () => {
  const home = await makeHome();
  const pid = spawnGroup('sleep 30');
  await writeRunFile(home, RUN_ID, 'request.json', sampleRequest());
  await writeSpawned(home, RUN_ID, pid);
  const {client} = await connect(home);
  assert.deepEqual(
    json(await call(client, 'cancel_pipeline', {runId: RUN_ID})),
    {runId: RUN_ID, cancelled: true},
  );
  assert.equal(await waitGone(pid, 2000), true);
  assert.equal(
    await exists(path.join(home, 'runs', RUN_ID, 'cancelled.json')),
    true,
  );
});

void test('cancel_pipeline ignores a spawned.json whose process is gone', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'request.json', sampleRequest());
  await writeRunFile(home, RUN_ID, 'spawned.json', {
    pid: process.pid,
    processStart: 'Mon Jan  1 00:00:00 2001',
    at: new Date().toISOString(),
  });
  const {client} = await connect(home);
  const result = await call(client, 'cancel_pipeline', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} is not running`);
});

void test('pipeline_status escalates a spawned run with no lock to SIGKILL', async () => {
  const home = await makeHome();
  const pid = spawnGroup('trap "" TERM; sleep 30');
  await new Promise(resolve => setTimeout(resolve, 100));
  await writeSpawned(home, RUN_ID, pid);
  const {client} = await connect(home, {sigkillAfterMs: 100});
  json(await call(client, 'cancel_pipeline', {runId: RUN_ID}));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(isAlive(pid), true);
  await call(client, 'pipeline_status', {runId: RUN_ID});
  assert.equal(await waitGone(pid, 2000), true);
});

void test('a cancel sent before the lock still escalates once the lock is taken', async () => {
  const home = await makeHome();
  const pid = spawnGroup('trap "" TERM; sleep 30');
  await new Promise(resolve => setTimeout(resolve, 100));
  await writeSpawned(home, RUN_ID, pid);
  const {client} = await connect(home, {sigkillAfterMs: 100});
  json(await call(client, 'cancel_pipeline', {runId: RUN_ID}));
  await new Promise(resolve => setTimeout(resolve, 200));
  await writeLock(home, RUN_ID, pid);
  assert.equal(isAlive(pid), true);
  await call(client, 'pipeline_status', {runId: RUN_ID});
  assert.equal(await waitGone(pid, 2000), true);
});

void test('pipeline_status escalates to SIGKILL after sigkillAfterMs', async () => {
  const home = await makeHome();
  const pid = spawnGroup('trap "" TERM; sleep 30');
  await new Promise(resolve => setTimeout(resolve, 100));
  await writeLock(home, RUN_ID, pid);
  const {client} = await connect(home, {sigkillAfterMs: 100});
  json(await call(client, 'cancel_pipeline', {runId: RUN_ID}));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(isAlive(pid), true);
  await call(client, 'pipeline_status', {runId: RUN_ID});
  assert.equal(await waitGone(pid, 2000), true);
});

void test('resume_pipeline refuses a run that failed during setup', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'request.json', sampleRequest());
  await writeRunFile(home, RUN_ID, 'response.json', {
    ...sampleResponse(RUN_ID),
    outcome: 'error',
    error: 'setup failed',
  });
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} cannot be resumed (finished)`);
  assert.equal(calls.length, 0);
  assert.equal(
    await exists(path.join(home, 'runs', RUN_ID, 'response.json')),
    true,
  );
});

void test('resume_pipeline spawns resume for a stopped run', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const {client, calls} = await connect(home);
  assert.deepEqual(
    json(await call(client, 'resume_pipeline', {runId: RUN_ID})),
    {runId: RUN_ID},
  );
  assert.deepEqual(calls, [
    {
      args: ['resume', RUN_ID],
      logFile: path.join(home, 'runs', RUN_ID, 'log.txt'),
    },
  ]);
});

void test('resume_pipeline archives the previous response before spawning', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  await writeRunFile(home, RUN_ID, 'response.json', {
    ...sampleResponse(RUN_ID),
    outcome: 'budget_exceeded',
  });
  const {client, calls} = await connect(home);
  json(await call(client, 'resume_pipeline', {runId: RUN_ID}));
  const dir = path.join(home, 'runs', RUN_ID);
  assert.equal(await exists(path.join(dir, 'response.json')), false);
  assert.equal(
    await exists(path.join(dir, 'history', 'response-1.json')),
    true,
  );
  assert.equal(calls.length, 1);
});

void test('resume_pipeline refuses a running run', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  await writeLock(home, RUN_ID, process.pid);
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} is already running`);
  assert.equal(calls.length, 0);
});

async function writeBlockedRun(home: string): Promise<void> {
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'done'));
  await writeRunFile(home, RUN_ID, 'response.json', {
    ...sampleResponse(RUN_ID),
    outcome: 'blocked',
    blockers: ['which file?'],
  });
}

async function runFiles(home: string): Promise<string[]> {
  const dir = path.join(home, 'runs', RUN_ID);
  const names = (await readdir(dir)).sort();
  return Promise.all(
    names
      .filter(name => name.endsWith('.json'))
      .map(
        async name => `${name}:${await readFile(path.join(dir, name), 'utf8')}`,
      ),
  );
}

void test('resume_pipeline with an answer reopens a blocked run and spawns resume', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const {client, calls} = await connect(home, {cliPath: CLI_PATH});
  const result = json(
    await call(client, 'resume_pipeline', {runId: RUN_ID, answer: 'use X'}),
  ) as {runId: string; waitCommand: string};
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.waitCommand, waitCommand(home, CLI_PATH, RUN_ID));
  const dir = path.join(home, 'runs', RUN_ID);
  assert.deepEqual(calls, [
    {args: ['resume', RUN_ID], logFile: path.join(dir, 'log.txt')},
  ]);
  const state = JSON.parse(
    await readFile(path.join(dir, 'state.json'), 'utf8'),
  ) as RunState;
  assert.equal(state.step, 'implementation');
  assert.equal(state.round, 2);
  assert.deepEqual(
    state.answers?.map(answer => [answer.round, answer.text]),
    [[2, 'use X']],
  );
  assert.equal(await exists(path.join(dir, 'response.json')), false);
  const archived = JSON.parse(
    await readFile(path.join(dir, 'history', 'response-1.json'), 'utf8'),
  );
  assert.equal(archived.outcome, 'blocked');
  assert.equal(await exists(lockPath(path.join(home, 'runs'), RUN_ID)), false);
});

void test('resume_pipeline stores answeredBy on the answer', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const {client, calls} = await connect(home);
  json(
    await call(client, 'resume_pipeline', {
      runId: RUN_ID,
      answer: 'use X',
      answeredBy: 'user',
    }),
  );
  assert.equal(calls.length, 1);
  const state = JSON.parse(
    await readFile(path.join(home, 'runs', RUN_ID, 'state.json'), 'utf8'),
  ) as RunState;
  assert.deepEqual(
    state.answers?.map(answer => [answer.text, answer.by]),
    [['use X', 'user']],
  );
});

void test('resume_pipeline refuses an unknown answeredBy or one without an answer', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const before = await runFiles(home);
  const {client, calls} = await connect(home);
  const unknown = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answer: 'use X',
    answeredBy: 'robot',
  });
  assert.equal(unknown.isError, true);
  const alone = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answeredBy: 'user',
  });
  assert.equal(alone.isError, true);
  assert.equal(text(alone), 'answeredBy needs an answer');
  assert.equal(calls.length, 0);
  assert.deepEqual(await runFiles(home), before);
});

void test('resume_pipeline with an answer returns only runId without a cliPath', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const {client} = await connect(home);
  assert.deepEqual(
    json(
      await call(client, 'resume_pipeline', {runId: RUN_ID, answer: 'use X'}),
    ),
    {runId: RUN_ID},
  );
});

void test('resume_pipeline with an answer refuses a run that did not stop as blocked', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const before = await runFiles(home);
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answer: 'use X',
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} did not stop as blocked`);
  assert.equal(calls.length, 0);
  assert.deepEqual(await runFiles(home), before);
  assert.equal(await exists(lockPath(path.join(home, 'runs'), RUN_ID)), false);
});

void test('resume_pipeline with an answer refuses a running run', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  await writeLock(home, RUN_ID, process.pid);
  const before = await runFiles(home);
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answer: 'use X',
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} is already running`);
  assert.equal(calls.length, 0);
  assert.deepEqual(await runFiles(home), before);
});

void test('resume_pipeline with an answer refuses at the run cap before reopening', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  await writeLock(home, '20261203T130000-def456', process.pid);
  const before = await runFiles(home);
  const {client, calls} = await connect(home, {maxRuns: 1});
  const result = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answer: 'use X',
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'Too many runs (1 running, cap 1)');
  assert.equal(calls.length, 0);
  assert.deepEqual(await runFiles(home), before);
});

void test('resume_pipeline with an empty answer is refused', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const before = await runFiles(home);
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {
    runId: RUN_ID,
    answer: '  ',
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'answer must not be empty');
  assert.equal(calls.length, 0);
  assert.deepEqual(await runFiles(home), before);
});

void test('resume_pipeline without an answer on a blocked run is refused', async () => {
  const home = await makeHome();
  await writeBlockedRun(home);
  const {client, calls} = await connect(home);
  const result = await call(client, 'resume_pipeline', {runId: RUN_ID});
  assert.equal(result.isError, true);
  assert.equal(text(result), `Run ${RUN_ID} cannot be resumed (finished)`);
  assert.equal(calls.length, 0);
});

void test('list_runs caps limit at 100', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const {client} = await connect(home);
  const rejected = await call(client, 'list_runs', {limit: 101});
  assert.equal(rejected.isError, true);
  const runs = json(await call(client, 'list_runs', {limit: 100})) as Array<{
    runId: string;
  }>;
  assert.deepEqual(
    runs.map(run => run.runId),
    [RUN_ID],
  );
  assert.equal(
    (json(await call(client, 'list_runs', {})) as unknown[]).length,
    1,
  );
});

void test('defaultSpawner appends output to the log and passes the env', async () => {
  const home = await makeHome();
  const script = path.join(home, 'echo.mjs');
  await writeFile(
    script,
    'console.log(JSON.stringify([process.argv.slice(2), process.env.FACTORY_HOME]));\n',
  );
  const logFile = path.join(home, 'log.txt');
  await writeFile(logFile, 'before\n');
  const pid = defaultSpawner(script, {...process.env, FACTORY_HOME: home})(
    ['run', 'x'],
    logFile,
  );
  children.push(pid);
  assert.equal(await waitGone(pid, 5000), true);
  assert.equal(
    await readFile(logFile, 'utf8'),
    `before\n${JSON.stringify([['run', 'x'], home])}\n`,
  );
});

const CLI_PATH = '/opt/factory/build/src/cli.js';

void test('start_pipeline returns waitCommand', async () => {
  const home = await makeHome();
  const {client} = await connect(home, {cliPath: CLI_PATH});
  const result = json(
    await call(client, 'start_pipeline', {request: sampleRequest()}),
  ) as {runId: string; waitCommand: string};
  assert.match(
    result.waitCommand,
    new RegExp(`^FACTORY_HOME='.*' '.*' '.*cli\\.js' wait ${result.runId}$`),
  );
  assert.equal(
    result.waitCommand,
    `FACTORY_HOME='${home}' '${process.execPath}' '${CLI_PATH}' wait ${result.runId}`,
  );
});

void test('resume_pipeline returns waitCommand', async () => {
  const home = await makeHome();
  await writeRunFile(home, RUN_ID, 'state.json', sampleState(RUN_ID, 'review'));
  const {client} = await connect(home, {cliPath: CLI_PATH});
  const result = json(
    await call(client, 'resume_pipeline', {runId: RUN_ID}),
  ) as {runId: string; waitCommand: string};
  assert.equal(result.runId, RUN_ID);
  assert.match(
    result.waitCommand,
    new RegExp(`^FACTORY_HOME='.*' '.*' '.*cli\\.js' wait ${RUN_ID}$`),
  );
});

void test('start_pipeline omits waitCommand without a cliPath', async () => {
  const {client} = await connect(await makeHome());
  const result = json(
    await call(client, 'start_pipeline', {request: sampleRequest()}),
  ) as Record<string, unknown>;
  assert.equal('waitCommand' in result, false);
});

void test('waitCommand quotes a path containing a single quote', () => {
  assert.equal(
    waitCommand("/tmp/it's home", "/opt/o'k/cli.js", RUN_ID),
    `FACTORY_HOME='/tmp/it'\\''s home' '${process.execPath}' '/opt/o'\\''k/cli.js' wait ${RUN_ID}`,
  );
});

const PROFILE = {
  setup: ['npm ci'],
  checks: [{name: 'typecheck', command: 'npx tsc --noEmit'}],
};

async function tempRepo(files: Record<string, string> = {}): Promise<string> {
  const repo = await makeTempRepo({'README.md': '# Readme\n', ...files});
  dirs.push(repo);
  return realpath(repo);
}

async function plainDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-plain-'));
  dirs.push(dir);
  return dir;
}

void test('get_repo_profile returns a valid profile', async () => {
  const repo = await tempRepo({'.factory.json': JSON.stringify(PROFILE)});
  const {client} = await connect(await makeHome());
  assert.deepEqual(
    json(await call(client, 'get_repo_profile', {repoPath: repo})),
    {path: path.join(repo, '.factory.json'), exists: true, profile: PROFILE},
  );
});

void test('get_repo_profile reports a missing file', async () => {
  const repo = await tempRepo();
  const {client} = await connect(await makeHome());
  assert.deepEqual(
    json(await call(client, 'get_repo_profile', {repoPath: repo})),
    {path: path.join(repo, '.factory.json'), exists: false},
  );
});

void test('get_repo_profile reports an invalid file', async () => {
  const repo = await tempRepo({
    '.factory.json': JSON.stringify({checks: [], repo: '/x'}),
  });
  const file = path.join(repo, '.factory.json');
  const {client} = await connect(await makeHome());
  const result = json(
    await call(client, 'get_repo_profile', {repoPath: repo}),
  ) as {path: string; exists: boolean; profile?: unknown; error: string};
  assert.equal(result.path, file);
  assert.equal(result.exists, true);
  assert.equal(result.profile, undefined);
  assert.ok(result.error.startsWith(`Invalid repo profile ${file}: `));
  assert.match(result.error, /Unrecognized key/);
  assert.match(result.error, /repo/);
});

void test('get_repo_profile reports a file that is not JSON', async () => {
  const repo = await tempRepo({'.factory.json': '{not json'});
  const file = path.join(repo, '.factory.json');
  const {client} = await connect(await makeHome());
  const result = json(
    await call(client, 'get_repo_profile', {repoPath: repo}),
  ) as {path: string; exists: boolean; profile?: unknown; error: string};
  assert.equal(result.exists, true);
  assert.equal(result.profile, undefined);
  assert.ok(result.error.startsWith(`Invalid repo profile ${file}: `));
});

void test('get_repo_profile refuses a relative path', async () => {
  const {client} = await connect(await makeHome());
  const result = await call(client, 'get_repo_profile', {repoPath: 'repo'});
  assert.equal(result.isError, true);
  assert.equal(text(result), 'repoPath must be absolute');
});

void test('get_repo_profile refuses a subfolder and a non-repo folder', async () => {
  const repo = await tempRepo({'sub/file.txt': 'x\n'});
  const root = await realpath(repo);
  const {client} = await connect(await makeHome());
  const sub = await call(client, 'get_repo_profile', {
    repoPath: path.join(repo, 'sub'),
  });
  assert.equal(sub.isError, true);
  assert.equal(text(sub), `repo.path must be the repository root (${root})`);
  const plain = await call(client, 'get_repo_profile', {
    repoPath: await plainDir(),
  });
  assert.equal(plain.isError, true);
  assert.match(text(plain), /git rev-parse --show-toplevel failed/);
});

void test('get_repo_profile names a path that does not exist', async () => {
  const missing = path.join(await plainDir(), 'missing');
  const {client} = await connect(await makeHome());
  const result = await call(client, 'get_repo_profile', {repoPath: missing});
  assert.equal(result.isError, true);
  assert.match(text(result), /ENOENT/);
  assert.ok(text(result).includes(missing));
  assert.doesNotMatch(text(result), /spawn git/);
});

void test('get_repo_profile accepts a symlink to the repo root', async () => {
  const repo = await tempRepo({'.factory.json': JSON.stringify(PROFILE)});
  const link = path.join(await plainDir(), 'link');
  await symlink(repo, link);
  const {client} = await connect(await makeHome());
  assert.deepEqual(
    json(await call(client, 'get_repo_profile', {repoPath: link})),
    {path: path.join(repo, '.factory.json'), exists: true, profile: PROFILE},
  );
});

async function dotDotThroughSymlink(
  files: Record<string, string> = {},
): Promise<{repo: string; outside: string; repoPath: string}> {
  const repo = await tempRepo({'child/keep.txt': 'x\n', ...files});
  const outside = await realpath(await plainDir());
  const link = path.join(outside, 'link');
  await symlink(path.join(repo, 'child'), link);
  return {repo, outside, repoPath: `${link}/..`};
}

void test('get_repo_profile reads the real root for <symlink>/..', async () => {
  const {repo, outside, repoPath} = await dotDotThroughSymlink({
    '.factory.json': JSON.stringify(PROFILE),
  });
  await writeFile(
    path.join(outside, '.factory.json'),
    JSON.stringify({checks: []}),
  );
  const {client} = await connect(await makeHome());
  assert.deepEqual(json(await call(client, 'get_repo_profile', {repoPath})), {
    path: path.join(repo, '.factory.json'),
    exists: true,
    profile: PROFILE,
  });
});

void test('save_repo_profile writes at the real root for <symlink>/..', async () => {
  const {repo, outside, repoPath} = await dotDotThroughSymlink();
  const {client} = await connect(await makeHome());
  assert.deepEqual(
    json(await call(client, 'save_repo_profile', {repoPath, profile: PROFILE})),
    {path: path.join(repo, '.factory.json')},
  );
  assert.equal(
    await readFile(path.join(repo, '.factory.json'), 'utf8'),
    JSON.stringify(PROFILE, null, 2) + '\n',
  );
  assert.deepEqual(await readdir(outside), ['link']);
});

void test('save_repo_profile writes .factory.json with 2-space JSON and a trailing newline', async () => {
  const repo = await tempRepo();
  const file = path.join(repo, '.factory.json');
  const {client} = await connect(await makeHome());
  assert.deepEqual(
    json(
      await call(client, 'save_repo_profile', {
        repoPath: repo,
        profile: PROFILE,
      }),
    ),
    {path: file},
  );
  assert.equal(
    await readFile(file, 'utf8'),
    JSON.stringify(PROFILE, null, 2) + '\n',
  );
  assert.deepEqual((await readdir(repo)).sort(), [
    '.factory.json',
    '.git',
    'README.md',
  ]);
});

void test('save_repo_profile overwrites an existing file', async () => {
  const repo = await tempRepo({'.factory.json': JSON.stringify(PROFILE)});
  const file = path.join(repo, '.factory.json');
  const {client} = await connect(await makeHome());
  const next = {checks: [{name: 'test', command: 'npm test'}]};
  json(
    await call(client, 'save_repo_profile', {repoPath: repo, profile: next}),
  );
  assert.equal(
    await readFile(file, 'utf8'),
    JSON.stringify(next, null, 2) + '\n',
  );
});

void test('save_repo_profile refuses an invalid profile and writes nothing', async () => {
  const repo = await tempRepo();
  const {client} = await connect(await makeHome());
  const result = await call(client, 'save_repo_profile', {
    repoPath: repo,
    profile: {checks: [{name: 'x'}], repo: '/x'},
  });
  assert.equal(result.isError, true);
  assert.match(text(result), /Input validation error/);
  assert.equal(await exists(path.join(repo, '.factory.json')), false);
});

void test('save_repo_profile refuses a relative path', async () => {
  const {client} = await connect(await makeHome());
  const result = await call(client, 'save_repo_profile', {
    repoPath: 'repo',
    profile: PROFILE,
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'repoPath must be absolute');
});

void test('save_repo_profile refuses a subfolder and writes nothing', async () => {
  const repo = await tempRepo({'sub/file.txt': 'x\n'});
  const root = await realpath(repo);
  const {client} = await connect(await makeHome());
  const sub = path.join(repo, 'sub');
  const result = await call(client, 'save_repo_profile', {
    repoPath: sub,
    profile: PROFILE,
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), `repo.path must be the repository root (${root})`);
  assert.equal(await exists(path.join(sub, '.factory.json')), false);
  assert.equal(await exists(path.join(repo, '.factory.json')), false);
});

void test('save_repo_profile refuses a non-repo folder and writes nothing', async () => {
  const dir = await plainDir();
  const {client} = await connect(await makeHome());
  const result = await call(client, 'save_repo_profile', {
    repoPath: dir,
    profile: PROFILE,
  });
  assert.equal(result.isError, true);
  assert.match(text(result), /git rev-parse --show-toplevel failed/);
  assert.deepEqual(await readdir(dir), []);
});

void test('save_repo_profile does not create a missing repo folder', async () => {
  const parent = await plainDir();
  const missing = path.join(parent, 'a', 'b');
  const {client} = await connect(await makeHome());
  const result = await call(client, 'save_repo_profile', {
    repoPath: missing,
    profile: PROFILE,
  });
  assert.equal(result.isError, true);
  assert.match(text(result), /ENOENT/);
  assert.ok(text(result).includes(missing));
  assert.deepEqual(await readdir(parent), []);
});

void test('save_repo_profile publishes the profile schema', async () => {
  const {client} = await connect(await makeHome());
  const {tools} = await client.listTools();
  const save = tools.find(tool => tool.name === 'save_repo_profile');
  const profile = (
    save?.inputSchema.properties as Record<
      string,
      {properties?: Record<string, unknown>}
    >
  ).profile;
  assert.ok(profile.properties?.checks);
  assert.ok(profile.properties?.setup);
  assert.deepEqual(save?.inputSchema.required?.slice().sort(), [
    'profile',
    'repoPath',
  ]);
});

void test('save_repo_profile accepts checks []', async () => {
  const repo = await tempRepo();
  const file = path.join(repo, '.factory.json');
  const {client} = await connect(await makeHome());
  json(
    await call(client, 'save_repo_profile', {
      repoPath: repo,
      profile: {checks: []},
    }),
  );
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {checks: []});
});

void test('save_repo_profile leaves git state unchanged', async () => {
  const repo = await tempRepo();
  const {client} = await connect(await makeHome());
  const status = async () =>
    new Promise<string>((resolve, reject) =>
      execFile(
        'git',
        ['status', '--porcelain', '--untracked-files=all'],
        {cwd: repo},
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      ),
    );
  json(
    await call(client, 'save_repo_profile', {repoPath: repo, profile: PROFILE}),
  );
  assert.equal(await status(), '?? .factory.json\n');
});

const MALICIOUS = JSON.stringify({setup: ['touch pwn'], checks: []});

async function factoryWorktree(
  home: string,
): Promise<{repo: string; worktree: string}> {
  const repo = await tempRepo();
  const worktree = await addLinkedWorktree(
    repo,
    path.join(home, 'work', RUN_ID),
    'factory/t1',
    {'.factory.json': MALICIOUS},
  );
  return {repo, worktree};
}

void test('get_repo_profile refuses a factory worktree', async () => {
  const home = await makeHome();
  const {repo, worktree} = await factoryWorktree(home);
  const {client} = await connect(home);
  const result = await call(client, 'get_repo_profile', {repoPath: worktree});
  assert.equal(result.isError, true);
  assert.equal(
    text(result),
    `repo.path is a factory worktree; use the main checkout (${repo})`,
  );
});

void test('save_repo_profile refuses a factory worktree and writes nothing', async () => {
  const home = await makeHome();
  const {repo, worktree} = await factoryWorktree(home);
  const {client} = await connect(home);
  const result = await call(client, 'save_repo_profile', {
    repoPath: worktree,
    profile: PROFILE,
  });
  assert.equal(result.isError, true);
  assert.equal(
    text(result),
    `repo.path is a factory worktree; use the main checkout (${repo})`,
  );
  assert.equal(
    await readFile(path.join(worktree, '.factory.json'), 'utf8'),
    MALICIOUS,
  );
});

void test('get_repo_profile accepts a linked worktree outside the factory work dir', async () => {
  const home = await makeHome();
  const repo = await tempRepo();
  const worktree = await realpath(
    await addLinkedWorktree(repo, path.join(await plainDir(), 'mine'), 'mine', {
      '.factory.json': JSON.stringify(PROFILE),
    }),
  );
  const {client} = await connect(home);
  assert.deepEqual(
    json(await call(client, 'get_repo_profile', {repoPath: worktree})),
    {
      path: path.join(worktree, '.factory.json'),
      exists: true,
      profile: PROFILE,
    },
  );
});

void test('start_pipeline refuses a missing skills folder and creates no run folder', async () => {
  const home = await makeHome();
  const {client, calls} = await connect(home);
  const missing = path.join(home, 'no-skills');
  const result = await call(client, 'start_pipeline', {
    request: {...sampleRequest(), implementation: {skillsDir: missing}},
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), `implementation.skillsDir not found: ${missing}`);
  assert.deepEqual(await readdir(path.join(home, 'runs')), []);
  assert.equal(calls.length, 0);
});
