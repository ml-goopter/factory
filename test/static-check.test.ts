import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile, rename, rm, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {after, test} from 'node:test';

import type {StaticCheck, StaticCheckRequest} from '../src/contracts.js';
import {createWorktree} from '../src/git.js';
import {runShell} from '../src/shell.js';
import {runSetup, runStaticCheck} from '../src/static-check.js';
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
