import assert from 'node:assert/strict';
import {readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import type {AgentTestRun, TestSpec} from '../src/contracts.js';
import {git} from '../src/git.js';
import {createTestRunner, testToolServer} from '../src/test-tool.js';
import type {TestRunner} from '../src/test-tool.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function repo(): Promise<string> {
  const dir = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(dir);
  return dir;
}

function runner(
  worktreePath: string,
  spec: TestSpec,
  runs: AgentTestRun[] = [],
  env: Record<string, string> = {},
  snapshots: Array<string | undefined> = [],
): TestRunner {
  return createTestRunner({
    spec,
    worktreePath,
    baseRef: 'HEAD',
    scope: {include: ['**']},
    env: {PATH: process.env.PATH ?? '', ...env},
    record: async run => {
      runs.push(run);
    },
    snapshot: async tree => {
      snapshots.push(tree);
    },
  });
}

const echoSpec: TestSpec = {
  command: 'echo "ran {suites} in $PWD"; exit 3',
  suitePattern: '[a-z_]+',
  item: '<{suite}>',
  join: '+',
};

void test('a valid call runs the filled command in the worktree and records it', async () => {
  const dir = await repo();
  await writeFile(path.join(dir, 'new.txt'), 'x\n');
  const runs: AgentTestRun[] = [];
  const result = await runner(dir, echoSpec, runs).run(['one', 'two']);
  assert.ok(!('error' in result));
  assert.equal(result.exitCode, 3);
  assert.equal(result.passed, false);
  assert.match(result.outputTail, /^ran <one>\+<two> in /);
  assert.ok(result.outputTail.trim().endsWith(path.basename(dir)));
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].suites, ['one', 'two']);
  assert.equal(runs[0].exitCode, 3);
  assert.deepEqual(runs[0].changedFiles, ['new.txt']);
  assert.equal(runs[0].outputTail, result.outputTail);
  assert.equal(runs[0].durationMs, result.durationMs);
  assert.ok(!Number.isNaN(Date.parse(runs[0].at)));
});

void test('a passing command reports passed', async () => {
  const dir = await repo();
  const result = await runner(dir, {
    command: 'true {suites}',
    suitePattern: '[a-z]+',
  }).run(['ok']);
  assert.ok(!('error' in result));
  assert.equal(result.exitCode, 0);
  assert.equal(result.passed, true);
});

void test('the command runs with the env it is given', async () => {
  const dir = await repo();
  const result = await runner(
    dir,
    {
      command: 'echo "$FACTORY_RUN_ID $EXTRA" {suites}',
      suitePattern: '[a-z]+',
      env: {FACTORY_RUN_ID: 'spec', EXTRA: 'spec'},
    },
    [],
    {FACTORY_RUN_ID: 'real', EXTRA: 'given'},
  ).run(['s']);
  assert.ok(!('error' in result));
  assert.equal(result.outputTail.trim(), 'real given s');
});

void test('invalid suites return an error naming the suite and run nothing', async () => {
  const dir = await repo();
  const marker = path.join(dir, 'ran');
  const runs: AgentTestRun[] = [];
  const result = await runner(
    dir,
    {command: `touch '${marker}' {suites}`, suitePattern: '[a-z]+'},
    runs,
  ).run(['good', 'Bad1']);
  assert.ok('error' in result);
  assert.match(result.error, /"Bad1"/);
  assert.equal(runs.length, 0);
  await assert.rejects(readFile(marker));
});

void test('a call made while a run is in progress is refused and does not count', async () => {
  const dir = await repo();
  const log = path.join(
    os.tmpdir(),
    `factory-tool-${process.pid}-${Date.now()}`,
  );
  cleanup.push(log);
  const runs: AgentTestRun[] = [];
  const test = createTestRunner({
    spec: {
      command: `s={suites}; echo start $s >> '${log}'; sleep 0.2; echo end $s >> '${log}'`,
      suitePattern: '[a-z]+',
    },
    worktreePath: dir,
    baseRef: 'HEAD',
    scope: {include: ['**']},
    env: {PATH: process.env.PATH ?? ''},
    record: async run => {
      runs.push(run);
    },
    limit: 2,
  });
  const [first, second] = await Promise.all([test.run(['a']), test.run(['b'])]);
  assert.ok(!('error' in first));
  assert.deepEqual(second, {error: 'A test run is already in progress'});
  const lines = (await readFile(log, 'utf8')).trim().split('\n');
  assert.deepEqual(lines, ['start a', 'end a']);
  assert.ok(!('error' in (await test.run(['c']))));
  assert.deepEqual(await test.run(['d']), {
    error: 'Test run limit reached for this round',
  });
  assert.equal(runs.length, 2);
});

void test('after a run nothing is left staged', async () => {
  const dir = await repo();
  await writeFile(path.join(dir, 'new.txt'), 'x\n');
  await writeFile(path.join(dir, 'README.md'), '# Changed\n');
  const result = await runner(dir, {
    command: 'echo junk > junk.txt; true {suites}',
    suitePattern: '[a-z]+',
  }).run(['s']);
  assert.ok(!('error' in result));
  const staged = await git(dir, ['diff', '--cached', '--name-only']);
  assert.equal(staged, '');
  const status = await git(dir, ['status', '--porcelain']);
  assert.deepEqual(status.trimEnd().split('\n').sort(), [
    ' M README.md',
    '?? new.txt',
  ]);
});

void test('the eleventh call is refused and refused calls do not count', async () => {
  const dir = await repo();
  const runs: AgentTestRun[] = [];
  const test = runner(
    dir,
    {command: 'true {suites}', suitePattern: '[a-z]+'},
    runs,
  );
  assert.ok('error' in (await test.run(['BAD'])));
  for (let i = 0; i < 10; i += 1) {
    assert.ok(!('error' in (await test.run(['ok']))));
  }
  assert.deepEqual(await test.run(['ok']), {
    error: 'Test run limit reached for this round',
  });
  assert.equal(runs.length, 10);
});

void test('a command that changes the worktree is reverted and says so', async () => {
  const dir = await repo();
  await writeFile(path.join(dir, 'kept.txt'), 'kept\n');
  const runs: AgentTestRun[] = [];
  const result = await runner(
    dir,
    {
      command:
        'echo junk > junk.txt; echo changed > README.md; echo done {suites}',
      suitePattern: '[a-z]+',
    },
    runs,
  ).run(['s']);
  assert.ok(!('error' in result));
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.outputTail,
    'Test command changed the worktree (reverted): README.md, junk.txt\ndone s\n',
  );
  assert.deepEqual(runs[0].changedFiles, ['kept.txt']);
  assert.equal(
    await readFile(path.join(dir, 'README.md'), 'utf8'),
    '# Readme\n',
  );
  assert.equal(await readFile(path.join(dir, 'kept.txt'), 'utf8'), 'kept\n');
  await assert.rejects(readFile(path.join(dir, 'junk.txt')));
});

void test('the snapshot tree is reported before the command and cleared after', async () => {
  const dir = await repo();
  const snapshots: Array<string | undefined> = [];
  const marker = path.join(dir, '.git', 'seen');
  const result = await runner(
    dir,
    {command: `echo {suites} > '${marker}'`, suitePattern: '[a-z]+'},
    [],
    {},
    snapshots,
  ).run(['s']);
  assert.ok(!('error' in result));
  assert.equal(snapshots.length, 2);
  assert.match(snapshots[0] ?? '', /^[0-9a-f]{40,64}$/);
  assert.equal(snapshots[1], undefined);
});

async function callTool(
  test: TestRunner,
  suites: string[],
): Promise<{isError?: boolean; content: Array<{type: string; text?: string}>}> {
  const server = testToolServer(test);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return (await client.callTool({
      name: 'run_tests',
      arguments: {suites},
    })) as {isError?: boolean; content: Array<{type: string; text?: string}>};
  } finally {
    await client.close();
  }
}

void test('the tool server is factory_tests with a timeout past the test timeout', async () => {
  const dir = await repo();
  const server = testToolServer(
    runner(dir, {command: 'true {suites}', suitePattern: '[a-z]+'}),
  );
  assert.equal(server.name, 'factory_tests');
  assert.equal(server.type, 'sdk');
  const timed = testToolServer(
    runner(dir, {
      command: 'true {suites}',
      suitePattern: '[a-z]+',
      timeoutMs: 1000,
    }),
  );
  assert.equal((server as {timeout?: number}).timeout, 960000);
  assert.equal((timed as {timeout?: number}).timeout, 61000);
});

void test('the run_tests tool is always loaded, never deferred', async () => {
  const dir = await repo();
  const server = testToolServer(
    runner(dir, {command: 'true {suites}', suitePattern: '[a-z]+'}),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const {tools} = await client.listTools();
    assert.deepEqual(
      tools.map(item => [item.name, item._meta?.['anthropic/alwaysLoad']]),
      [['run_tests', true]],
    );
  } finally {
    await client.close();
  }
});

void test('the run_tests tool is not marked read-only, so the CLI never runs it alongside other tools', async () => {
  const dir = await repo();
  const server = testToolServer(
    runner(dir, {command: 'true {suites}', suitePattern: '[a-z]+'}),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const {tools} = await client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].annotations?.readOnlyHint, undefined);
  } finally {
    await client.close();
  }
});

void test('the tool returns the run result as JSON', async () => {
  const dir = await repo();
  const result = await callTool(
    runner(dir, {command: 'echo hi {suites}', suitePattern: '[a-z]+'}),
    ['s'],
  );
  assert.notEqual(result.isError, true);
  const body = JSON.parse(result.content[0].text ?? '');
  assert.deepEqual(Object.keys(body).sort(), [
    'durationMs',
    'exitCode',
    'outputTail',
    'passed',
  ]);
  assert.equal(body.exitCode, 0);
  assert.equal(body.passed, true);
  assert.equal(body.outputTail, 'hi s\n');
});

void test('the tool maps a runner error to an error result', async () => {
  const dir = await repo();
  const result = await callTool(
    runner(dir, {command: 'true {suites}', suitePattern: '[a-z]+'}),
    ['BAD'],
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0].text ?? '', /"BAD"/);
});
