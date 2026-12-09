import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import type {SDKResultMessage} from '@anthropic-ai/claude-agent-sdk';

import {main} from '../src/cli.js';
import {PipelineResponseSchema} from '../src/contracts.js';
import {emptyLedger} from '../src/decide.js';
import {REVIEW_SYSTEM_PROMPT} from '../src/prompts.js';
import {
  acquireRunLock,
  lockPath,
  processStartTime,
  releaseRunLockSync,
} from '../src/run-lock.js';
import {fakeQuery} from './helpers/fake-query.js';
import type {QueryCall} from './helpers/fake-query.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const USAGE =
  'Usage: factory run <requestFile> [--run-id <runId>] | factory resume <runId> [--answer <text> [--answered-by user|session]] | factory wait <runId> [--interval <ms>] | factory serve-mcp [--http [--host <host>] [--port <port>] [--token-file <path>] [--allow-remote]] | factory doctor | factory install --claude-code [--scope user|project] [--dry-run] | factory install --mcp-json | factory install --paperclip';
const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-home-'));
  cleanup.push(home);
  return home;
}

function isReview(call: QueryCall): boolean {
  const prompt = call.options?.systemPrompt;
  return (
    typeof prompt === 'object' &&
    !Array.isArray(prompt) &&
    prompt.type === 'preset' &&
    prompt.append === REVIEW_SYSTEM_PROMPT
  );
}

function capture(): {out: string[]; stdout: (s: string) => void} {
  const out: string[] = [];
  return {out, stdout: s => out.push(s)};
}

const neverCalled = fakeQuery(() => {
  throw new Error('agent should not be called');
});

void test('prints usage and returns 2 without arguments', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main([], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

void test('prints usage and returns 2 for an unknown command', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['go', 'x'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

void test('runs a request file and prints the approved response', async () => {
  const repo = await makeTempRepo({
    'README.md': '# Readme\n',
    '.factory.json': JSON.stringify({checks: [{name: 'ok', command: 'true'}]}),
  });
  cleanup.push(repo);
  const home = await makeHome();
  const requestFile = path.join(home, 'request.json');
  await writeFile(
    requestFile,
    JSON.stringify({
      task: {
        id: 'greet',
        title: 'Add greeting',
        goal: 'Write a greeting file',
        acceptanceCriteria: ['hello.txt exists'],
        scope: {include: ['**']},
      },
      repo: {path: repo, baseRef: 'main'},
      limits: {},
    }),
  );
  const queryFn = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [],
          priorStatus: [],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return {
      session_id: 'impl-sess',
      structured_output: {
        status: 'complete',
        summary: 'done',
        responses: [],
        testsRun: [],
        blockers: [],
      },
    } as Partial<SDKResultMessage>;
  });
  const {out, stdout} = capture();
  const code = await main(['run', requestFile], {
    queryFn,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0);
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.equal(response.outcome, 'approved');
  assert.ok(response.commit);
});

void test('returns 1 for an invalid request file', async () => {
  const home = await makeHome();
  const requestFile = path.join(home, 'request.json');
  await writeFile(requestFile, JSON.stringify({task: {id: 'x'}}));
  const {out, stdout} = capture();
  const code = await main(['run', requestFile], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.match(out.join(''), /^Error: /);
  assert.equal(neverCalled.calls.length, 0);
});

void test('returns 1 and says not found when resuming an unknown run', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['resume', '20261203T120000-abcdef'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.match(out.join(''), /^Error: .*not found/);
  assert.equal(
    await exists(path.join(home, 'runs', '20261203T120000-abcdef')),
    false,
  );
});

void test('runs main when started through a symlink, as npm bin does', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-bin-'));
  cleanup.push(dir);
  const link = path.join(dir, 'factory');
  await symlink(fileURLToPath(new URL('../src/cli.js', import.meta.url)), link);
  const run = promisify(execFile);
  const result = await run(process.execPath, [link], {cwd: dir}).then(
    () => ({code: 0, stdout: ''}),
    (error: {code: number; stdout: string}) => error,
  );
  assert.equal(result.code, 2);
  assert.equal(result.stdout, `${USAGE}\n`);
});

const run = promisify(execFile);

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

async function makeTarget(
  command: string,
): Promise<{repo: string; home: string}> {
  const repo = await makeTempRepo({
    'README.md': '# Readme\n',
    '.factory.json': JSON.stringify({checks: [{name: 'ok', command}]}),
  });
  cleanup.push(repo);
  const home = await makeHome();
  return {repo, home};
}

async function writeCheck(repo: string, command: string): Promise<void> {
  await writeFile(
    path.join(repo, '.factory.json'),
    JSON.stringify({checks: [{name: 'ok', command}]}),
  );
}

async function writeRequest(home: string, repoPath: string): Promise<string> {
  const requestFile = path.join(home, 'request.json');
  await writeFile(
    requestFile,
    JSON.stringify({
      task: {
        id: 'greet',
        title: 'Add greeting',
        goal: 'Write a greeting file',
        acceptanceCriteria: ['hello.txt exists'],
        scope: {include: ['**']},
      },
      repo: {path: repoPath, baseRef: 'main'},
      limits: {},
    }),
  );
  return requestFile;
}

function approving() {
  return fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [],
          priorStatus: [],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return {
      session_id: 'impl-sess',
      structured_output: {
        status: 'complete',
        summary: 'done',
        responses: [],
        testsRun: [],
        blockers: [],
      },
    } as Partial<SDKResultMessage>;
  });
}

const RUN_ID = '20261203T120000-a1b2c3';

void test('run with --run-id uses that id and writes request.json', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  const {out, stdout} = capture();
  const code = await main(['run', requestFile, '--run-id', RUN_ID], {
    queryFn: approving(),
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0);
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.equal(response.runId, RUN_ID);
  const saved = JSON.parse(
    await readFile(path.join(home, 'runs', RUN_ID, 'request.json'), 'utf8'),
  );
  assert.equal(saved.task.id, 'greet');
  assert.equal(await exists(path.join(home, 'runs', RUN_ID, 'pid')), false);
});

void test('run refuses a relative repo.path', async () => {
  const home = await makeHome();
  const requestFile = await writeRequest(home, 'some/repo');
  const {out, stdout} = capture();
  const code = await main(['run', requestFile, '--run-id', RUN_ID], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), 'Error: repo.path must be absolute\n');
  assert.equal(await exists(path.join(home, 'runs')), false);
});

void test('run refuses an existing run id', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  await mkdir(path.join(home, 'runs', RUN_ID), {recursive: true});
  await writeFile(path.join(home, 'runs', RUN_ID, 'state.json'), '{}');
  const {out, stdout} = capture();
  const code = await main(['run', requestFile, '--run-id', RUN_ID], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), `Error: Run ${RUN_ID} already exists\n`);
  assert.equal(
    await exists(path.join(home, 'runs', RUN_ID, 'request.json')),
    false,
  );
});

void test('run refuses an invalid --run-id', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  const {out, stdout} = capture();
  const code = await main(['run', requestFile, '--run-id', '../x'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), 'Error: Invalid run ID ../x\n');
  assert.equal(await exists(path.join(home, 'runs')), false);
});

void test('run refuses while the run lock is live', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  const runsDir = path.join(home, 'runs');
  await acquireRunLock(runsDir, RUN_ID);
  try {
    const {out, stdout} = capture();
    const code = await main(['run', requestFile, '--run-id', RUN_ID], {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
    });
    assert.equal(code, 1);
    assert.equal(out.join(''), `Error: Run ${RUN_ID} is already running\n`);
    assert.equal(await exists(path.join(runsDir, RUN_ID, 'pid')), true);
    assert.equal(neverCalled.calls.length, 0);
  } finally {
    releaseRunLockSync(runsDir, RUN_ID);
  }
});

void test('serve-mcp serves MCP from the factory home', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const served: string[] = [];
  const code = await main(['serve-mcp'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    serveMcp: async factoryHome => {
      served.push(factoryHome);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(served, [home]);
  assert.equal(out.join(''), '');
});

void test('serve-mcp with extra arguments prints usage', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['serve-mcp', 'extra'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

void test('doctor prints one line per check and exits 0 when all pass', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['doctor'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    checkHealth: async () => ({
      ok: true,
      checks: [
        {name: 'node', ok: true, level: 'error', detail: 'Node v22.3.0'},
        {
          name: 'claude-cli',
          ok: false,
          level: 'warning',
          detail: 'claude not found on PATH',
          fix: 'Install Claude Code.',
        },
      ],
    }),
  });
  assert.equal(code, 0);
  assert.equal(
    out.join(''),
    'PASS node: Node v22.3.0\n' +
      'WARN claude-cli: claude not found on PATH Fix: Install Claude Code.\n',
  );
});

void test('doctor exits 1 when a check fails', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['doctor'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    checkHealth: async () => ({
      ok: false,
      checks: [
        {
          name: 'git',
          ok: false,
          level: 'error',
          detail: 'git not found on PATH',
          fix: 'Install git.',
        },
      ],
    }),
  });
  assert.equal(code, 1);
  assert.equal(
    out.join(''),
    'FAIL git: git not found on PATH Fix: Install git.\n',
  );
});

void test('doctor with extra arguments prints usage', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['doctor', 'extra'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

function runCliDoctor(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{code: number | null; stdout: string}> {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [cli, 'doctor'],
      {cwd, env, timeout: 50_000},
      (error, stdout) =>
        resolve({code: error ? (error.code as number | null) : 0, stdout}),
    );
  });
}

function homeLine(stdout: string): string {
  const line = stdout.split('\n').find(l => / factory-home: /.test(l));
  assert.ok(line, stdout);
  return line;
}

void test('the CLI defaults FACTORY_HOME to the package root, not the current directory', async () => {
  const cwd = await makeHome();
  const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
  const env = {...process.env};
  delete env.FACTORY_HOME;
  const {stdout} = await runCliDoctor(cwd, env);
  const line = homeLine(stdout);
  assert.ok(
    line.includes(`${path.resolve(packageRoot)} (default: package root)`),
    line,
  );
  assert.ok(!line.includes(cwd), line);
});

void test('the CLI uses FACTORY_HOME as given when it is set', async () => {
  const cwd = await makeHome();
  const home = await makeHome();
  const {stdout} = await runCliDoctor(cwd, {
    ...process.env,
    FACTORY_HOME: home,
  });
  assert.match(homeLine(stdout), /^PASS factory-home: /);
  assert.ok(homeLine(stdout).includes(`${home} (from FACTORY_HOME)`), stdout);
});

async function parseServe(
  args: string[],
  fail?: Error,
): Promise<{code: number; out: string; calls: unknown[]}> {
  const home = await makeHome();
  const {out, stdout} = capture();
  const calls: unknown[] = [];
  const code = await main(['serve-mcp', ...args], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    serveMcp: async () => {
      calls.push('stdio');
    },
    serveMcpHttp: async (factoryHome, options) => {
      assert.equal(factoryHome, home);
      calls.push(options);
      if (fail) throw fail;
    },
  });
  return {code, out: out.join(''), calls};
}

void test('serve-mcp --http defaults to loopback on port 7341', async () => {
  const result = await parseServe(['--http']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls, [
    {host: '127.0.0.1', port: 7341, allowRemote: false},
  ]);
});

void test('serve-mcp --http takes host, port, token file and allow-remote', async () => {
  const result = await parseServe([
    '--token-file',
    '/tmp/token',
    '--http',
    '--host',
    '0.0.0.0',
    '--port',
    '8080',
    '--allow-remote',
  ]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls, [
    {host: '0.0.0.0', port: 8080, tokenFile: '/tmp/token', allowRemote: true},
  ]);
});

void test('serve-mcp rejects bad HTTP arguments with usage', async () => {
  for (const args of [
    ['--host', '127.0.0.1'],
    ['--token-file', '/tmp/token'],
    ['--allow-remote'],
    ['--http', '--http'],
    ['--http', '--port'],
    ['--http', '--port', '0'],
    ['--http', '--port', '65536'],
    ['--http', '--port', 'abc'],
    ['--http', '--host', '--allow-remote'],
    ['--http', '--host', 'a', '--host', 'b'],
    ['--http', '--token-file', ''],
    ['--http', '--verbose'],
  ]) {
    const result = await parseServe(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.out, `${USAGE}\n`);
    assert.deepEqual(result.calls, []);
  }
});

void test('serve-mcp --http prints a start error and exits 1', async () => {
  const result = await parseServe(['--http'], new Error('needs a token'));
  assert.equal(result.code, 1);
  assert.equal(result.out, 'Error: needs a token\n');
});

void test('resume archives the previous response', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  const budget = fakeQuery(() => ({
    subtype: 'error_max_budget_usd',
    is_error: true,
    errors: ['budget exhausted'],
    session_id: 'impl-sess',
    total_cost_usd: 1,
  }));
  const first = capture();
  assert.equal(
    await main(['run', requestFile, '--run-id', RUN_ID], {
      queryFn: budget,
      factoryHome: home,
      stdout: first.stdout,
    }),
    1,
  );
  const runFolder = path.join(home, 'runs', RUN_ID);
  const before = JSON.parse(
    await readFile(path.join(runFolder, 'response.json'), 'utf8'),
  );
  assert.equal(before.outcome, 'budget_exceeded');
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID], {
    queryFn: approving(),
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0, out.join(''));
  const archived = JSON.parse(
    await readFile(path.join(runFolder, 'history', 'response-1.json'), 'utf8'),
  );
  assert.equal(archived.outcome, 'budget_exceeded');
  const after = JSON.parse(
    await readFile(path.join(runFolder, 'response.json'), 'utf8'),
  );
  assert.equal(after.outcome, 'approved');
  assert.equal(await exists(path.join(runFolder, 'pid')), false);
});

function blocking() {
  return fakeQuery(call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [],
          priorStatus: [],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    return {
      session_id: 'impl-sess',
      structured_output: {
        status: 'blocked',
        summary: 'stuck',
        responses: [],
        testsRun: [],
        blockers: ['which file?'],
      },
    } as Partial<SDKResultMessage>;
  });
}

async function runBlocked(): Promise<string> {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  const first = capture();
  assert.equal(
    await main(['run', requestFile, '--run-id', RUN_ID], {
      queryFn: blocking(),
      factoryHome: home,
      stdout: first.stdout,
    }),
    1,
  );
  const response = PipelineResponseSchema.parse(JSON.parse(first.out.join('')));
  assert.equal(response.outcome, 'blocked');
  assert.deepEqual(response.blockers, ['which file?']);
  return home;
}

void test('resume --answer reopens a blocked run and continues it', async () => {
  const home = await runBlocked();
  const queryFn = approving();
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID, '--answer', 'hello.txt'], {
    queryFn,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0, out.join(''));
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.deepEqual(response.rounds[1].implementation.request.guidance, [
    'hello.txt',
  ]);
  assert.deepEqual(
    response.answers?.map(answer => answer.text),
    ['hello.txt'],
  );
  const implementation = queryFn.calls.filter(call => !isReview(call))[0];
  assert.equal(implementation.options?.resume, 'impl-sess');
  assert.ok(implementation.prompt.includes('"guidance"'));
  assert.ok(implementation.prompt.includes('hello.txt'));
  const runFolder = path.join(home, 'runs', RUN_ID);
  const archived = JSON.parse(
    await readFile(path.join(runFolder, 'history', 'response-1.json'), 'utf8'),
  );
  assert.equal(archived.outcome, 'blocked');
  assert.equal(await exists(path.join(runFolder, 'pid')), false);
});

void test('resume --answered-by stores who answered', async () => {
  const home = await runBlocked();
  const {out, stdout} = capture();
  const code = await main(
    ['resume', RUN_ID, '--answer', 'hello.txt', '--answered-by', 'session'],
    {queryFn: approving(), factoryHome: home, stdout},
  );
  assert.equal(code, 0, out.join(''));
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.deepEqual(
    response.answers?.map(answer => [answer.text, answer.by]),
    [['hello.txt', 'session']],
  );
});

void test('resume --answer refuses a run that did not stop as blocked', async () => {
  const {repo, home} = await makeTarget('true');
  const requestFile = await writeRequest(home, repo);
  assert.equal(
    await main(['run', requestFile, '--run-id', RUN_ID], {
      queryFn: approving(),
      factoryHome: home,
      stdout: capture().stdout,
    }),
    0,
  );
  const responseFile = path.join(home, 'runs', RUN_ID, 'response.json');
  const before = await readFile(responseFile, 'utf8');
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID, '--answer', 'x'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), `Error: Run ${RUN_ID} did not stop as blocked\n`);
  assert.equal(await readFile(responseFile, 'utf8'), before);
  assert.equal(await exists(path.join(home, 'runs', RUN_ID, 'pid')), false);
});

void test('resume --answer refuses an empty answer', async () => {
  const home = await runBlocked();
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID, '--answer', '   '], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), 'Error: answer must not be empty\n');
});

void test('resume prints usage for a missing answer or another flag', async () => {
  const home = await makeHome();
  for (const argv of [
    ['resume', RUN_ID, '--answer'],
    ['resume', RUN_ID, '--other', 'x'],
    ['resume', RUN_ID, '--answered-by', 'user'],
    ['resume', RUN_ID, '--answer', 'x', '--answered-by', 'robot'],
    ['resume', RUN_ID, '--answer', 'x', '--answered-by'],
    ['resume', RUN_ID, '--answer', 'x', '--other', 'user'],
  ]) {
    const {out, stdout} = capture();
    const code = await main(argv, {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
    });
    assert.equal(code, 2);
    assert.equal(out.join(''), `${USAGE}\n`);
  }
});

void test('resume refuses a relative repo.path in state.json', async () => {
  const home = await makeHome();
  const runFolder = path.join(home, 'runs', RUN_ID);
  await mkdir(runFolder, {recursive: true});
  await writeFile(
    path.join(runFolder, 'state.json'),
    JSON.stringify({
      runId: RUN_ID,
      request: {
        task: {
          id: 'greet',
          title: 'Add greeting',
          goal: 'Write a greeting file',
          acceptanceCriteria: ['hello.txt exists'],
          scope: {include: ['**']},
        },
        repo: {path: 'some/repo', baseRef: 'main'},
        limits: {},
      },
      worktreePath: path.join(home, 'work', RUN_ID),
      baseCommit: 'a'.repeat(40),
      round: 1,
      step: 'implementation',
      rounds: [],
      spentUsd: 0,
      ledger: emptyLedger(),
    }),
  );
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), 'Error: repo.path must be absolute\n');
  assert.equal(await exists(path.join(runFolder, 'pid')), false);
});

void test('resume --answer refuses a relative repo.path before writing', async () => {
  const home = await runBlocked();
  const runFolder = path.join(home, 'runs', RUN_ID);
  const stateFile = path.join(runFolder, 'state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  state.request.repo.path = 'some/repo';
  await writeFile(stateFile, JSON.stringify(state));
  const before = await readFile(stateFile, 'utf8');
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID, '--answer', 'x'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(out.join(''), 'Error: repo.path must be absolute\n');
  assert.equal(await readFile(stateFile, 'utf8'), before);
  assert.equal(await exists(path.join(runFolder, 'response.json')), true);
});

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    return;
  }
}

async function pgrepPids(args: string[]): Promise<number[]> {
  return run('pgrep', args).then(
    ({stdout}) => stdout.split(/\s+/).filter(Boolean).map(Number),
    () => [],
  );
}

async function processGroup(pid: number): Promise<number | undefined> {
  return run('ps', ['-o', 'pgid=', '-p', String(pid)]).then(
    ({stdout}) => Number(stdout.trim()) || undefined,
    () => undefined,
  );
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return check();
}

void test('SIGTERM stops the run, its checks and its lock', async () => {
  const {repo, home} = await makeTarget('true');
  const slowScript = path.join(home, 'slow.sh');
  await writeFile(slowScript, 'sleep 31.7\ntrue\n');
  await writeCheck(repo, `sh ${slowScript}`);
  const requestFile = await writeRequest(home, repo);
  const helper = fileURLToPath(
    new URL('./helpers/cli-with-fake.js', import.meta.url),
  );
  const child = spawn(
    process.execPath,
    [helper, 'run', requestFile, '--run-id', RUN_ID],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {...process.env, FACTORY_HOME: home},
    },
  );
  const stderr: Buffer[] = [];
  child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk));
  const childErr = () => Buffer.concat(stderr).toString('utf8');
  const checkGroups = new Set<number>();
  const findCheck = async () => {
    for (const pid of await pgrepPids(['-f', slowScript])) {
      const group = await processGroup(pid);
      if (group !== undefined) checkGroups.add(group);
    }
    return checkGroups.size > 0;
  };
  const checkGroupsAlive = async () => {
    for (const group of checkGroups) {
      if ((await pgrepPids(['-g', String(group)])).length > 0) return true;
    }
    return false;
  };
  const exited = new Promise<number | null>(resolve =>
    child.on('exit', code => resolve(code)),
  );
  const runFolder = path.join(home, 'runs', RUN_ID);
  try {
    assert.ok(await waitFor(findCheck, 10_000), childErr());
    process.kill(-child.pid!, 'SIGTERM');
    const code = await Promise.race([
      exited,
      new Promise<string>(resolve =>
        setTimeout(() => resolve('timeout'), 3_000),
      ),
    ]);
    assert.equal(code, 130, childErr());
    assert.equal(await exists(path.join(runFolder, 'pid')), false);
    assert.equal(
      await waitFor(async () => !(await checkGroupsAlive()), 1_000),
      true,
      childErr(),
    );
    const state = JSON.parse(
      await readFile(path.join(runFolder, 'state.json'), 'utf8'),
    );
    assert.equal(state.step, 'static_check');
  } finally {
    killGroup(child.pid!);
    await findCheck();
    for (const group of checkGroups) killGroup(group);
  }
  await writeCheck(repo, 'true');
  const {out, stdout} = capture();
  const code = await main(['resume', RUN_ID], {
    queryFn: approving(),
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0, out.join(''));
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.equal(response.outcome, 'approved');
});

const WAIT_RUN_ID = '20261203T120000-abc123';

function waitState(step: string): Record<string, unknown> {
  return {
    runId: WAIT_RUN_ID,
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
    worktreePath: `/tmp/work/${WAIT_RUN_ID}`,
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    round: 1,
    step,
    rounds: [],
    spentUsd: 0.5,
    ledger: {open: [], nits: [], nextId: 1},
  };
}

async function waitRunDir(home: string): Promise<string> {
  const dir = path.join(home, 'runs', WAIT_RUN_ID);
  await mkdir(dir, {recursive: true});
  return dir;
}

async function writeWaitLock(home: string, pid: number): Promise<string> {
  const processStart = await processStartTime(pid);
  assert.ok(processStart);
  const file = lockPath(path.join(home, 'runs'), WAIT_RUN_ID);
  await writeFile(
    file,
    JSON.stringify({pid, runId: WAIT_RUN_ID, processStart}),
  );
  return file;
}

function waitSleeper(onSleep: (n: number, ms: number) => Promise<void>): {
  sleeps: number[];
  sleep: (ms: number) => Promise<void>;
} {
  const sleeps: number[] = [];
  return {
    sleeps,
    sleep: async ms => {
      sleeps.push(ms);
      if (sleeps.length > 200) throw new Error('wait did not stop');
      await onSleep(sleeps.length, ms);
    },
  };
}

void test('wait prints the status once a run finishes', async () => {
  const home = await makeHome();
  const dir = await waitRunDir(home);
  await writeFile(
    path.join(dir, 'state.json'),
    JSON.stringify(waitState('done')),
  );
  const lock = await writeWaitLock(home, process.pid);
  const {sleeps, sleep} = waitSleeper(async n => {
    if (n === 2) {
      await writeFile(
        path.join(dir, 'response.json'),
        JSON.stringify({
          runId: WAIT_RUN_ID,
          outcome: 'approved',
          branch: 'factory/t1',
          worktreePath: `/tmp/work/${WAIT_RUN_ID}`,
          openFindings: [],
          nits: [],
          rounds: [],
          totalCostUsd: 1,
        }),
      );
      await rm(lock);
    }
  });
  const {out, stdout} = capture();
  const code = await main(['wait', WAIT_RUN_ID], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    sleep,
  });
  assert.equal(code, 0);
  assert.deepEqual(sleeps, [5000, 5000]);
  assert.equal(out.length, 1);
  const status = JSON.parse(out.join('')) as {status: string; outcome: string};
  assert.equal(status.status, 'finished');
  assert.equal(status.outcome, 'approved');
});

void test('wait passes --interval to sleep', async () => {
  const home = await makeHome();
  const dir = await waitRunDir(home);
  await writeFile(
    path.join(dir, 'state.json'),
    JSON.stringify(waitState('review')),
  );
  const lock = await writeWaitLock(home, process.pid);
  const {sleeps, sleep} = waitSleeper(async () => {
    await rm(lock, {force: true});
  });
  const {out, stdout} = capture();
  const code = await main(['wait', WAIT_RUN_ID, '--interval', '250'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
    sleep,
  });
  assert.equal(code, 0);
  assert.deepEqual(sleeps, [250]);
  assert.equal(
    (JSON.parse(out.join('')) as {status: string}).status,
    'stopped',
  );
});

void test('wait returns for stopped, cancelled and failed_to_start', async () => {
  const cases: Array<[string, (dir: string) => Promise<void>]> = [
    [
      'stopped',
      async dir => {
        await writeFile(
          path.join(dir, 'state.json'),
          JSON.stringify(waitState('review')),
        );
      },
    ],
    [
      'cancelled',
      async dir => {
        const state = path.join(dir, 'state.json');
        await writeFile(state, JSON.stringify(waitState('review')));
        const old = new Date(Date.now() - 60_000);
        await utimes(state, old, old);
        await writeFile(
          path.join(dir, 'cancelled.json'),
          JSON.stringify({at: new Date().toISOString()}),
        );
      },
    ],
    [
      'failed_to_start',
      async dir => {
        await writeFile(path.join(dir, 'log.txt'), 'boom\n');
      },
    ],
  ];
  for (const [expected, setup] of cases) {
    const home = await makeHome();
    await setup(await waitRunDir(home));
    const {sleeps, sleep} = waitSleeper(async () => {});
    const {out, stdout} = capture();
    const code = await main(['wait', WAIT_RUN_ID], {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
      sleep,
    });
    assert.equal(code, 0, expected);
    assert.deepEqual(sleeps, [], expected);
    assert.equal(
      (JSON.parse(out.join('')) as {status: string}).status,
      expected,
    );
  }
});

void test('wait reports an unknown run', async () => {
  for (const runId of ['20260101T000000-abcdef', 'not-a-run']) {
    const home = await makeHome();
    const {out, stdout} = capture();
    const code = await main(['wait', runId], {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
      sleep: async () => {
        throw new Error('should not sleep');
      },
    });
    assert.equal(code, 1);
    assert.equal(out.join(''), `Error: Run ${runId} not found\n`);
  }
});

void test('wait prints usage for a bad --interval or extra arguments', async () => {
  const bad = [
    ['wait'],
    ['wait', WAIT_RUN_ID, '--interval'],
    ['wait', WAIT_RUN_ID, '--interval', '0'],
    ['wait', WAIT_RUN_ID, '--interval', '-5'],
    ['wait', WAIT_RUN_ID, '--interval', '1.5'],
    ['wait', WAIT_RUN_ID, '--interval', 'abc'],
    ['wait', WAIT_RUN_ID, '--every', '10'],
    ['wait', WAIT_RUN_ID, 'extra'],
  ];
  for (const argv of bad) {
    const home = await makeHome();
    const {out, stdout} = capture();
    const code = await main(argv, {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(out.join(''), `${USAGE}\n`);
  }
});

void test('wait escalates a cancelled run that ignores SIGTERM', async () => {
  const home = await makeHome();
  const dir = await waitRunDir(home);
  const child = spawn('sh', ['-c', 'trap "" TERM; sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const pid = child.pid;
  assert.ok(pid);
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    await writeWaitLock(home, pid);
    await writeFile(
      path.join(dir, 'cancelled.json'),
      JSON.stringify({at: new Date(Date.now() - 60_000).toISOString()}),
    );
    process.kill(-pid, 'SIGTERM');
    const {sleeps, sleep} = waitSleeper(
      () => new Promise(resolve => setTimeout(resolve, 50)),
    );
    const {out, stdout} = capture();
    const code = await main(['wait', WAIT_RUN_ID, '--interval', '50'], {
      queryFn: neverCalled,
      factoryHome: home,
      stdout,
      sleep,
    });
    assert.equal(code, 0);
    assert.ok(sleeps.length >= 1);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
    assert.equal(out.length, 1);
    assert.notEqual(
      (JSON.parse(out.join('')) as {status: string}).status,
      'running',
    );
  } finally {
    killGroup(pid);
  }
});

void test('run refuses a missing caller prompt file before creating the run', async () => {
  const home = await makeHome();
  const requestFile = await writeRequest(home, '/tmp/repo');
  const missing = path.join(home, 'nope.md');
  const request = JSON.parse(await readFile(requestFile, 'utf8'));
  request.implementation = {systemPromptFile: missing};
  await writeFile(requestFile, JSON.stringify(request));
  const {out, stdout} = capture();
  const code = await main(['run', requestFile, '--run-id', RUN_ID], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.equal(
    out.join(''),
    `Error: implementation.systemPromptFile not found: ${missing}\n`,
  );
  assert.equal(await exists(path.join(home, 'runs')), false);
});
