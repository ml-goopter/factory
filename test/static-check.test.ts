import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {after, test} from 'node:test';

import type {
  StaticCheck,
  StaticCheckRequest,
  TestSpec,
} from '../src/contracts.js';
import {createWorktree} from '../src/git.js';
import {runShell} from '../src/shell.js';
import {runSetup, runStaticCheck, testEnv} from '../src/static-check.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function setup(): Promise<string> {
  const repo = await makeTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'README.md': '# Readme\n',
  });
  const worktree = `${repo}-wt`;
  cleanup.push(repo, worktree);
  await createWorktree(repo, 'main', 'factory/t1', worktree);
  await writeFile(path.join(worktree, 'src/a.ts'), 'export const a = 2;\n');
  return worktree;
}

function request(
  worktreePath: string,
  checks: StaticCheck[],
  include = ['**'],
): StaticCheckRequest {
  return {
    worktreePath,
    baseRef: 'main',
    round: 2,
    checks,
    scope: {include},
  };
}

void test('reports each check outcome and fails when one check fails', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [
      {name: 'ok', command: 'true'},
      {name: 'bad', command: 'exit 3'},
    ]),
  );
  assert.equal(response.passed, false);
  assert.deepEqual(
    response.outcomes.map(o => [o.name, o.command, o.exitCode]),
    [
      ['ok', 'true', 0],
      ['bad', 'exit 3', 3],
    ],
  );
  assert.ok(response.outcomes.every(o => o.durationMs >= 0));
});

void test('passes when every check passes and changes are in scope', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [{name: 'ok', command: 'true'}]),
  );
  assert.equal(response.passed, true);
  assert.deepEqual(response.changes.outOfScope, []);
});

void test('skips a check whose when globs match no changed file', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [
      {name: 'py', command: 'true', when: ['**/*.py']},
      {name: 'ts', command: 'true', when: ['**/*.ts']},
    ]),
  );
  assert.deepEqual(
    response.outcomes.map(o => o.name),
    ['ts'],
  );
});

void test('runs fixers before checks and reports their changes', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [
      {
        name: 'fmt',
        command: 'test -f fixed.txt',
        fix: 'echo x > fixed.txt; exit 1',
      },
    ]),
  );
  assert.ok(response.changes.files.some(f => f.path === 'fixed.txt'));
  assert.equal(response.outcomes[0].exitCode, 0);
  assert.equal(response.passed, true);
});

void test('keeps only the last 200 lines of output', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [
      {
        name: 'long',
        command:
          'i=1; while [ $i -le 250 ]; do echo "line $i"; i=$((i+1)); done',
      },
    ]),
  );
  const lines = response.outcomes[0].outputTail.split('\n');
  assert.equal(lines[0], 'line 51');
  assert.equal(lines.filter(line => line !== '').length, 200);
  assert.equal(lines.filter(line => line !== '').at(-1), 'line 250');
});

void test('exposes round, worktree, base ref and changed files to commands', async () => {
  const worktree = await setup();
  await writeFile(path.join(worktree, 'src/new.ts'), 'export const b = 3;\n');
  const response = await runStaticCheck(
    request(worktree, [
      {
        name: 'env',
        command:
          'echo $FACTORY_ROUND; echo $FACTORY_BASE_REF; echo $FACTORY_WORKTREE; echo $CUSTOM; cat "$FACTORY_CHANGED_FILES"; echo "$FACTORY_CHANGED_FILES" > list-path',
        env: {CUSTOM: 'custom-value'},
      },
    ]),
  );
  const output = response.outcomes[0].outputTail;
  assert.match(output, /^2$/m);
  assert.match(output, /^main$/m);
  assert.ok(output.includes(worktree));
  assert.match(output, /^custom-value$/m);
  assert.match(output, /^src\/a\.ts$/m);
  assert.match(output, /^src\/new\.ts$/m);
  const listPath = (
    await readFile(path.join(worktree, 'list-path'), 'utf8')
  ).trim();
  assert.equal(existsSync(listPath), false);
  assert.equal(existsSync(path.dirname(listPath)), false);
});

void test('kills a hanging check at its timeout and reports exit code 124', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [{name: 'hang', command: 'sleep 5', timeoutMs: 200}]),
  );
  const outcome = response.outcomes[0];
  assert.equal(outcome.exitCode, 124);
  assert.ok(outcome.outputTail.endsWith('timed out after 200ms'));
  assert.ok(outcome.durationMs < 4000);
  assert.equal(response.passed, false);
});

void test('runShell kills the whole process group on timeout', async () => {
  const worktree = await setup();
  const pidFile = path.join(worktree, 'sleep.pid');
  const result = await runShell(
    `sleep 5 & echo $! > "${pidFile}"; echo started; wait`,
    {cwd: worktree, timeoutMs: 300},
  );
  assert.equal(result.exitCode, 124);
  assert.match(result.output, /started/);
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.throws(() => process.kill(pid, 0));
});

void test('runShell merges stdout and stderr in order', async () => {
  const worktree = await setup();
  const result = await runShell(
    'echo one; sleep 0.05; echo two >&2; sleep 0.05; echo three',
    {
      cwd: worktree,
      timeoutMs: 5000,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'one\ntwo\nthree\n');
});

void test('an out-of-scope change fails with only the scope outcome', async () => {
  const worktree = await setup();
  await writeFile(path.join(worktree, 'README.md'), '# Changed\n');
  const response = await runStaticCheck(
    request(worktree, [{name: 'ok', command: 'true'}], ['src/**']),
  );
  assert.equal(response.passed, false);
  assert.deepEqual(response.changes.outOfScope, ['README.md']);
  assert.deepEqual(response.outcomes, [
    {
      name: 'scope',
      command: 'scope check',
      exitCode: 1,
      outputTail: 'Files changed outside the task scope:\nREADME.md',
      durationMs: 0,
    },
  ]);
});

void test('an out-of-scope change runs no fixer and no check command', async () => {
  const worktree = await setup();
  await writeFile(path.join(worktree, 'README.md'), '# Changed\n');
  const outside = `${worktree}-markers`;
  cleanup.push(outside);
  await runStaticCheck(
    request(
      worktree,
      [
        {
          name: 'lint',
          command: `mkdir -p ${outside} && touch ${outside}/checked`,
          fix: `mkdir -p ${outside} && touch ${outside}/fixed`,
        },
      ],
      ['src/**'],
    ),
  );
  assert.equal(existsSync(path.join(outside, 'checked')), false);
  assert.equal(existsSync(path.join(outside, 'fixed')), false);
});

void test('an in-scope change adds no scope outcome', async () => {
  const worktree = await setup();
  const response = await runStaticCheck(
    request(worktree, [{name: 'ok', command: 'true'}], ['src/**']),
  );
  assert.deepEqual(
    response.outcomes.map(outcome => outcome.name),
    ['ok'],
  );
});

void test('runSetup stops at the first failing command', async () => {
  const worktree = await setup();
  const outcomes = await runSetup(worktree, ['true', 'exit 1', 'touch never']);
  assert.deepEqual(
    outcomes.map(o => [o.name, o.command, o.exitCode]),
    [
      ['true', 'true', 0],
      ['exit 1', 'exit 1', 1],
    ],
  );
  assert.equal(existsSync(path.join(worktree, 'never')), false);
});

async function profileSetup(withProfile: boolean): Promise<string> {
  const files: Record<string, string> = {
    'src/a.ts': 'export const a = 1;\n',
  };
  if (withProfile) {
    files['.factory.json'] = '{"checks": []}\n';
  }
  const repo = await makeTempRepo(files);
  const worktree = `${repo}-wt`;
  cleanup.push(repo, worktree, `${worktree}-markers`);
  await createWorktree(repo, 'main', 'factory/t1', worktree);
  return worktree;
}

async function assertProfileRejected(
  worktree: string,
  name = '.factory.json',
): Promise<void> {
  const outside = `${worktree}-markers`;
  const response = await runStaticCheck(
    request(worktree, [
      {
        name: 'lint',
        command: `mkdir -p "${outside}" && touch "${outside}/checked"`,
        fix: `mkdir -p "${outside}" && touch "${outside}/fixed"`,
      },
    ]),
  );
  assert.equal(response.passed, false);
  assert.ok(response.changes.outOfScope.includes(name));
  const scope = response.outcomes.find(outcome => outcome.name === 'scope');
  assert.ok(scope);
  assert.ok(scope.outputTail.split('\n').includes(name));
  assert.equal(existsSync(path.join(outside, 'checked')), false);
  assert.equal(existsSync(path.join(outside, 'fixed')), false);
}

void test('adding .factory.json fails the scope check', async () => {
  const worktree = await profileSetup(false);
  await writeFile(path.join(worktree, '.factory.json'), '{"checks": []}\n');
  await assertProfileRejected(worktree);
});

void test('modifying .factory.json fails the scope check', async () => {
  const worktree = await profileSetup(true);
  await writeFile(
    path.join(worktree, '.factory.json'),
    '{"checks": [{"name": "x", "command": "true"}]}\n',
  );
  await assertProfileRejected(worktree);
});

void test('deleting .factory.json fails the scope check', async () => {
  const worktree = await profileSetup(true);
  await unlink(path.join(worktree, '.factory.json'));
  await assertProfileRejected(worktree);
});

void test('renaming .factory.json fails the scope check', async () => {
  const worktree = await profileSetup(true);
  await rename(
    path.join(worktree, '.factory.json'),
    path.join(worktree, 'profile.json'),
  );
  await assertProfileRejected(worktree);
});

void test('adding .FACTORY.JSON fails the scope check', async () => {
  const worktree = await profileSetup(false);
  await writeFile(path.join(worktree, '.FACTORY.JSON'), '{"checks": []}\n');
  await assertProfileRejected(worktree, '.FACTORY.JSON');
});

void test('adding .factory.j\u017Fon fails the scope check', async () => {
  const worktree = await profileSetup(false);
  const name = '.factory.j\u017Fon';
  await writeFile(path.join(worktree, name), '{"checks": []}\n');
  await assertProfileRejected(worktree, name);
});

interface TestTools {
  worktree: string;
  script: string;
  exitFile: string;
  marker: string;
}

async function testSetup(): Promise<TestTools> {
  const worktree = await setup();
  const tools = `${worktree}-tools`;
  cleanup.push(tools);
  await mkdir(tools, {recursive: true});
  const script = path.join(tools, 'run-tests.sh');
  const exitFile = path.join(tools, 'exit-code');
  const marker = path.join(tools, 'ran');
  await writeFile(
    script,
    [
      '#!/bin/sh',
      `touch "${marker}"`,
      'echo "args: $*"',
      'echo "slot: $FACTORY_RUN_SLOT"',
      'echo "run: $FACTORY_RUN_ID"',
      'echo "extra: $EXTRA"',
      `exit "$(cat "${exitFile}")"`,
      '',
    ].join('\n'),
  );
  await chmod(script, 0o755);
  await writeFile(exitFile, '0\n');
  return {worktree, script, exitFile, marker};
}

function testRequest(
  tools: TestTools,
  opts: {
    checks?: StaticCheck[];
    include?: string[];
    spec?: Partial<TestSpec>;
    suites?: string[];
    agentSuites?: {suite: string; file: string}[];
  } = {},
): StaticCheckRequest {
  return {
    ...request(tools.worktree, opts.checks ?? [], opts.include),
    tests: {
      spec: {
        command: `"${tools.script}" {suites}`,
        suitePattern: '[a-z_./]+',
        join: ' ',
        ...opts.spec,
      },
      suites: opts.suites ?? ['suite_a'],
      agentSuites: opts.agentSuites ?? [],
      runId: '20261204T182457-B95C82',
    },
  };
}

void test('runs the tests after the checks pass and reports a tests outcome', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      checks: [{name: 'ok', command: 'true'}],
      suites: ['suite_a', 'suite_b'],
    }),
  );
  assert.equal(response.passed, true);
  assert.deepEqual(
    response.outcomes.map(o => o.name),
    ['ok', 'tests'],
  );
  const tests = response.outcomes[1];
  assert.equal(tests.command, `"${tools.script}" suite_a suite_b`);
  assert.equal(tests.exitCode, 0);
  assert.match(tests.outputTail, /^args: suite_a suite_b$/m);
});

void test('a failing static check skips the tests', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {checks: [{name: 'bad', command: 'exit 1'}]}),
  );
  assert.equal(response.passed, false);
  assert.deepEqual(
    response.outcomes.map(o => o.name),
    ['bad'],
  );
  assert.equal(existsSync(tools.marker), false);
});

void test('an out-of-scope change skips the tests', async () => {
  const tools = await testSetup();
  await writeFile(path.join(tools.worktree, 'README.md'), '# Changed\n');
  const response = await runStaticCheck(
    testRequest(tools, {include: ['src/**']}),
  );
  assert.equal(response.passed, false);
  assert.deepEqual(
    response.outcomes.map(o => o.name),
    ['scope'],
  );
  assert.equal(existsSync(tools.marker), false);
});

void test('a failing test command fails the step with its output', async () => {
  const tools = await testSetup();
  await writeFile(tools.exitFile, '1\n');
  const response = await runStaticCheck(testRequest(tools));
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.exitCode, 1);
  assert.match(tests.outputTail, /^args: suite_a$/m);
});

void test('gates agent suites whose file changed in scope, de-duplicated', async () => {
  const tools = await testSetup();
  await writeFile(path.join(tools.worktree, 'src/a.test.ts'), 'test\n');
  const response = await runStaticCheck(
    testRequest(tools, {
      include: ['src/**'],
      agentSuites: [
        {suite: 'agent_new', file: 'src/a.test.ts'},
        {suite: 'suite_a', file: 'src/a.test.ts'},
        {suite: 'agent_new', file: 'src/a.test.ts'},
      ],
    }),
  );
  assert.equal(response.passed, true);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.command, `"${tools.script}" suite_a agent_new`);
  assert.ok(tests.outputTail.startsWith('args: suite_a agent_new\n'));
});

void test('lists agent suites whose file is unchanged or out of scope as not gated', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      include: ['src/**'],
      agentSuites: [
        {suite: 'agent_unchanged', file: 'src/other.test.ts'},
        {suite: 'agent_outside', file: 'README.md'},
      ],
    }),
  );
  assert.equal(response.passed, true);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.command, `"${tools.script}" suite_a`);
  assert.deepEqual(tests.outputTail.split('\n').slice(0, 3), [
    'Not gated: agent_unchanged (src/other.test.ts not changed in scope)',
    'Not gated: agent_outside (README.md not changed in scope)',
    'args: suite_a',
  ]);
});

void test('an invalid suite fails the tests outcome without running it', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {suites: ['bad suite']}),
  );
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.notEqual(tests.exitCode, 0);
  assert.match(tests.outputTail, /contains characters outside/);
  assert.equal(existsSync(tools.marker), false);
});

void test('runs no tests when no suite is gated', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      suites: [],
      agentSuites: [{suite: 'agent_x', file: 'src/none.ts'}],
    }),
  );
  assert.equal(response.passed, true);
  assert.deepEqual(response.outcomes, []);
  assert.equal(existsSync(tools.marker), false);
});

void test('a test command that changes the worktree fails the gate', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {command: `"${tools.script}" {suites} && touch left-behind.txt`},
    }),
  );
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.notEqual(tests.exitCode, 0);
  assert.ok(
    tests.outputTail.endsWith(
      'Test command changed the worktree:\nleft-behind.txt',
    ),
  );
  assert.equal(existsSync(path.join(tools.worktree, 'left-behind.txt')), false);
});

void test('a test command that edits a changed file fails the gate', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {
        command: `"${tools.script}" {suites} && echo more >> src/a.ts`,
      },
    }),
  );
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.ok(
    tests.outputTail.endsWith('Test command changed the worktree:\nsrc/a.ts'),
  );
  assert.equal(
    await readFile(path.join(tools.worktree, 'src/a.ts'), 'utf8'),
    'export const a = 2;\n',
  );
});

void test('a test command that deletes a file has it restored', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {command: `"${tools.script}" {suites} && rm README.md`},
    }),
  );
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.ok(
    tests.outputTail.endsWith('Test command changed the worktree:\nREADME.md'),
  );
  assert.equal(
    await readFile(path.join(tools.worktree, 'README.md'), 'utf8'),
    '# Readme\n',
  );
});

void test('a test command may write ignored files', async () => {
  const tools = await testSetup();
  const exclude = (
    await runShell('git rev-parse --git-path info/exclude', {
      cwd: tools.worktree,
      timeoutMs: 5000,
    })
  ).output.trim();
  await mkdir(path.dirname(path.resolve(tools.worktree, exclude)), {
    recursive: true,
  });
  await writeFile(path.resolve(tools.worktree, exclude), 'cache/\n');
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {
        command: `"${tools.script}" {suites} && mkdir -p cache && touch cache/x`,
      },
    }),
  );
  assert.equal(response.passed, true);
  assert.ok(existsSync(path.join(tools.worktree, 'cache/x')));
});

void test('a change made by a check command is not blamed on the tests', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      checks: [{name: 'writer', command: 'echo x > from-check.txt'}],
    }),
  );
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.exitCode, 0);
  assert.doesNotMatch(tests.outputTail, /changed the worktree/);
  assert.equal(response.passed, true);
});

void test('kills a test command at its timeout', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {command: 'sleep 5 # {suites}', timeoutMs: 1000},
    }),
  );
  assert.equal(response.passed, false);
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.exitCode, 124);
  assert.match(tests.outputTail, /timed out after 1000ms/);
  assert.ok(tests.durationMs < 4000);
});

void test('the test command sees the run id, run slot and spec env', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {spec: {env: {EXTRA: 'extra-value'}}}),
  );
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.match(tests.outputTail, /^run: 20261204T182457-B95C82$/m);
  assert.match(tests.outputTail, /^slot: factory_20261204t182457_b95c82$/m);
  assert.match(tests.outputTail, /^extra: extra-value$/m);
});

void test('spec env cannot override the factory variables', async () => {
  const tools = await testSetup();
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {env: {FACTORY_RUN_SLOT: 'mine', FACTORY_RUN_ID: 'mine'}},
    }),
  );
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  assert.match(tests.outputTail, /^slot: factory_20261204t182457_b95c82$/m);
  assert.match(tests.outputTail, /^run: 20261204T182457-B95C82$/m);
});

void test('testEnv adds the spec env, run id and slot to the check env', () => {
  const ctx = {
    worktreePath: '/w',
    baseRef: 'main',
    round: 3,
    runId: '20261204T182457-B95C82',
  };
  const spec: TestSpec = {
    command: '{suites}',
    suitePattern: '.*',
    env: {EXTRA: 'extra', FACTORY_RUN_ID: 'mine'},
  };
  const env = testEnv(spec, ctx);
  assert.equal(env.EXTRA, 'extra');
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.FACTORY_WORKTREE, '/w');
  assert.equal(env.FACTORY_BASE_REF, 'main');
  assert.equal(env.FACTORY_ROUND, '3');
  assert.equal(env.FACTORY_RUN_ID, '20261204T182457-B95C82');
  assert.equal(env.FACTORY_RUN_SLOT, 'factory_20261204t182457_b95c82');
  assert.equal(env.FACTORY_CHANGED_FILES, undefined);
  assert.equal(testEnv(spec, ctx, '/list').FACTORY_CHANGED_FILES, '/list');
});

void test('the gate does not run on an empty change set', async () => {
  const tools = await testSetup();
  await writeFile(
    path.join(tools.worktree, 'src/a.ts'),
    'export const a = 1;\n',
  );
  const response = await runStaticCheck(testRequest(tools));
  assert.equal(response.changes.files.length, 0);
  assert.equal(
    response.outcomes.find(o => o.name === 'tests'),
    undefined,
  );
  assert.equal(existsSync(tools.marker), false);
});

void test('the gate output tail is capped after the not-gated notes', async () => {
  const tools = await testSetup();
  const agentSuites = Array.from({length: 5}, (_, i) => ({
    suite: `dropped_${i}`,
    file: `missing_${i}.ts`,
  }));
  const response = await runStaticCheck(
    testRequest(tools, {
      spec: {command: 'seq 1 300 # {suites}'},
      agentSuites,
    }),
  );
  const tests = response.outcomes.find(o => o.name === 'tests');
  assert.ok(tests);
  const lines = tests.outputTail.split('\n');
  assert.equal(lines.at(-1), '');
  assert.equal(lines.length - 1, 200);
  assert.equal(lines.at(-2), '300');
});
