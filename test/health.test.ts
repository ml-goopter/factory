import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  checkBuild,
  checkClaudeCli,
  checkClaudeLogin,
  checkFactoryHome,
  checkGit,
  checkNode,
  formatCheck,
  nodeHealthExec,
  nodeHealthFs,
  runHealthChecks,
} from '../src/health.js';
import type {
  ExecResult,
  FileInfo,
  HealthDeps,
  HealthExec,
} from '../src/health.js';

const ROOT = '/opt/factory';
const HOME = '/home/me';
const CLI = '/opt/factory/build/src/cli.js';

interface FakeFile {
  mtimeMs?: number;
  dir?: boolean;
  writable?: boolean;
  text?: string;
}

function fakeFs(files: Record<string, FakeFile>): HealthDeps['fs'] {
  return {
    async stat(file): Promise<FileInfo | undefined> {
      const entry = files[file];
      if (entry === undefined) return undefined;
      return {mtimeMs: entry.mtimeMs ?? 0, isDirectory: entry.dir ?? false};
    },
    async listFiles(dir) {
      const prefix = `${dir}/`;
      return Object.keys(files)
        .filter(file => file.startsWith(prefix) && !files[file].dir)
        .map(file => file.slice(prefix.length));
    },
    async isWritable(file) {
      return files[file]?.writable ?? false;
    },
    async readFile(file) {
      return files[file]?.text;
    },
  };
}

type Programs = Record<string, ExecResult | undefined>;

function fakeExec(programs: Programs): HealthExec & {calls: string[]} {
  const calls: string[] = [];
  const exec = async (file: string, args: string[]) => {
    const key = [file, ...args].join(' ');
    calls.push(key);
    return programs[key] ?? {ok: false, stdout: ''};
  };
  return Object.assign(exec, {calls});
}

const GOOD_PROGRAMS: Programs = {
  'git --version': {ok: true, stdout: 'git version 2.47.0\n'},
  'git config --global user.name': {ok: true, stdout: 'Ann\n'},
  'git config --global user.email': {ok: true, stdout: 'ann@example.com\n'},
  'claude --version': {ok: true, stdout: '2.1.0 (Claude Code)\n'},
};

const GOOD_FILES: Record<string, FakeFile> = {
  '/opt/factory': {dir: true, writable: true},
  [CLI]: {mtimeMs: 2000},
  '/opt/factory/src/cli.ts': {mtimeMs: 1000},
  '/opt/factory/src/lib/health.ts': {mtimeMs: 1500},
};

function deps(overrides: Partial<HealthDeps> = {}): HealthDeps {
  return {
    env: {ANTHROPIC_API_KEY: 'sk-test'},
    nodeVersion: 'v22.3.0',
    packageRoot: ROOT,
    homeDir: HOME,
    fs: fakeFs(GOOD_FILES),
    exec: fakeExec(GOOD_PROGRAMS),
    ...overrides,
  };
}

void test('node passes on 22 or later and fails before', () => {
  assert.equal(checkNode(deps({nodeVersion: 'v22.0.0'})).ok, true);
  assert.equal(checkNode(deps({nodeVersion: 'v24.1.0'})).ok, true);
  const old = checkNode(deps({nodeVersion: 'v20.11.1'}));
  assert.equal(old.ok, false);
  assert.equal(old.level, 'error');
  assert.match(old.detail, /v20\.11\.1/);
  assert.match(old.fix ?? '', /Node 22/);
});

void test('build passes when cli.js is not older than any source', async () => {
  const check = await checkBuild(deps());
  assert.equal(check.ok, true, check.detail);
  const same = await checkBuild(
    deps({fs: fakeFs({...GOOD_FILES, [CLI]: {mtimeMs: 1500}})}),
  );
  assert.equal(same.ok, true, same.detail);
});

void test('build fails when cli.js is missing', async () => {
  const files = {...GOOD_FILES};
  delete files[CLI];
  const check = await checkBuild(deps({fs: fakeFs(files)}));
  assert.equal(check.ok, false);
  assert.match(check.detail, /build\/src\/cli\.js not found/);
  assert.match(check.fix ?? '', /npm run build/);
});

void test('build fails when a source is newer than cli.js', async () => {
  const check = await checkBuild(
    deps({
      fs: fakeFs({
        ...GOOD_FILES,
        '/opt/factory/src/lib/health.ts': {mtimeMs: 3000},
        '/opt/factory/src/notes.md': {mtimeMs: 9000},
      }),
    }),
  );
  assert.equal(check.ok, false);
  assert.match(check.detail, /older than src\/lib\/health\.ts/);
  assert.match(check.fix ?? '', /npm run build/);
});

void test('factory-home reports the default source and passes when writable', async () => {
  const check = await checkFactoryHome(deps());
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /^\/opt\/factory \(default: package root\)/);
  assert.match(check.detail, /writable/);
});

void test('factory-home reports FACTORY_HOME from the environment', async () => {
  const check = await checkFactoryHome(
    deps({
      env: {FACTORY_HOME: '/srv/fh'},
      fs: fakeFs({'/srv/fh': {dir: true, writable: true}}),
    }),
  );
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /^\/srv\/fh \(from FACTORY_HOME\)/);
});

void test('factory-home checks the home it is given, not the env', async () => {
  const check = await checkFactoryHome(
    deps({
      env: {FACTORY_HOME: '/srv/fh'},
      factoryHome: '/srv/given',
      fs: fakeFs({'/srv/given': {dir: true, writable: true}}),
    }),
  );
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /^\/srv\/given \(as configured\)/);
});

void test('factory-home passes when a missing folder has a writable parent', async () => {
  const check = await checkFactoryHome(
    deps({
      env: {FACTORY_HOME: '/srv/new/home'},
      fs: fakeFs({'/srv': {dir: true, writable: true}}),
    }),
  );
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /does not exist yet; \/srv is writable/);
});

void test('factory-home fails when it is not writable', async () => {
  const check = await checkFactoryHome(
    deps({
      env: {FACTORY_HOME: '/srv/fh'},
      fs: fakeFs({'/srv/fh': {dir: true, writable: false}}),
    }),
  );
  assert.equal(check.ok, false);
  assert.match(check.detail, /\/srv\/fh is not writable/);
  assert.ok(check.fix);
});

void test('factory-home fails when it is a file', async () => {
  const check = await checkFactoryHome(
    deps({
      env: {FACTORY_HOME: '/srv/fh'},
      fs: fakeFs({'/srv/fh': {writable: true}}),
    }),
  );
  assert.equal(check.ok, false);
  assert.match(check.detail, /is not a folder/);
});

void test('claude-login passes on ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN', async () => {
  const key = await checkClaudeLogin(deps({env: {ANTHROPIC_API_KEY: 'sk'}}));
  assert.equal(key.ok, true);
  assert.match(key.detail, /ANTHROPIC_API_KEY is set/);
  assert.doesNotMatch(key.detail, /sk/);
  const token = await checkClaudeLogin(
    deps({env: {CLAUDE_CODE_OAUTH_TOKEN: 'tok'}}),
  );
  assert.equal(token.ok, true);
  assert.match(token.detail, /CLAUDE_CODE_OAUTH_TOKEN is set/);
});

void test('claude-login passes on a credentials file under ~/.claude', async () => {
  const check = await checkClaudeLogin(
    deps({env: {}, fs: fakeFs({'/home/me/.claude/.credentials.json': {}})}),
  );
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /\/home\/me\/\.claude\/\.credentials\.json/);
});

void test('claude-login passes on a credentials file under CLAUDE_CONFIG_DIR', async () => {
  const env = {CLAUDE_CONFIG_DIR: '/cfg'};
  const check = await checkClaudeLogin(
    deps({env, fs: fakeFs({'/cfg/.credentials.json': {}})}),
  );
  assert.equal(check.ok, true, check.detail);
  const elsewhere = await checkClaudeLogin(
    deps({env, fs: fakeFs({'/home/me/.claude/.credentials.json': {}})}),
  );
  assert.equal(elsewhere.ok, false);
});

void test('claude-login passes on a Keychain login recorded in .claude.json', async () => {
  const account = JSON.stringify({oauthAccount: {emailAddress: 'a@b.c'}});
  const home = await checkClaudeLogin(
    deps({env: {}, fs: fakeFs({'/home/me/.claude.json': {text: account}})}),
  );
  assert.equal(home.ok, true, home.detail);
  const configured = await checkClaudeLogin(
    deps({
      env: {CLAUDE_CONFIG_DIR: '/cfg'},
      fs: fakeFs({'/cfg/.claude.json': {text: account}}),
    }),
  );
  assert.equal(configured.ok, true, configured.detail);
});

void test('claude-login fails with no key, token or login', async () => {
  const none = await checkClaudeLogin(deps({env: {}, fs: fakeFs({})}));
  assert.equal(none.ok, false);
  assert.equal(none.level, 'error');
  assert.match(none.fix ?? '', /\/login/);
  const loggedOut = await checkClaudeLogin(
    deps({
      env: {ANTHROPIC_API_KEY: ''},
      fs: fakeFs({'/home/me/.claude.json': {text: '{"numStartups": 3}'}}),
    }),
  );
  assert.equal(loggedOut.ok, false);
  const broken = await checkClaudeLogin(
    deps({env: {}, fs: fakeFs({'/home/me/.claude.json': {text: 'not json'}})}),
  );
  assert.equal(broken.ok, false);
});

void test('git passes with git on PATH and a global identity', async () => {
  const check = await checkGit(deps());
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /git version 2\.47\.0/);
  assert.doesNotMatch(check.detail, /ann@example\.com/);
});

void test('git fails when it is not on PATH', async () => {
  const check = await checkGit(deps({exec: fakeExec({})}));
  assert.equal(check.ok, false);
  assert.match(check.detail, /not found on PATH/);
  assert.match(check.fix ?? '', /Install git/);
});

void test('git fails when the global name or email is missing', async () => {
  const check = await checkGit(
    deps({
      exec: fakeExec({
        ...GOOD_PROGRAMS,
        'git config --global user.name': {ok: true, stdout: '\n'},
        'git config --global user.email': undefined,
      }),
    }),
  );
  assert.equal(check.ok, false);
  assert.match(check.detail, /user\.name and user\.email not set/);
  assert.match(check.fix ?? '', /git config --global user\.name/);
  assert.match(check.fix ?? '', /git config --global user\.email/);
  const emailOnly = await checkGit(
    deps({
      exec: fakeExec({
        ...GOOD_PROGRAMS,
        'git config --global user.email': undefined,
      }),
    }),
  );
  assert.match(emailOnly.detail, /global user\.email not set/);
  assert.doesNotMatch(emailOnly.fix ?? '', /user\.name/);
});

void test('claude-cli is a warning: passes on PATH, warns when missing', async () => {
  const found = await checkClaudeCli(deps());
  assert.equal(found.ok, true);
  assert.equal(found.level, 'warning');
  const missing = await checkClaudeCli(deps({exec: fakeExec({})}));
  assert.equal(missing.ok, false);
  assert.equal(missing.level, 'warning');
  assert.ok(missing.fix);
});

void test('claude-cli tells a missing claude from a failing one', async () => {
  const missing = await checkClaudeCli(
    deps({
      exec: fakeExec({
        'claude --version': {ok: false, stdout: '', notFound: true},
      }),
    }),
  );
  assert.match(missing.detail, /not found on PATH/);
  const failing = await checkClaudeCli(deps({exec: fakeExec({})}));
  assert.match(failing.detail, /failed or timed out/);
});

void test('the report is ok when every error-level check passes', async () => {
  const report = await runHealthChecks(deps());
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.checks.map(check => check.name),
    ['node', 'build', 'factory-home', 'claude-login', 'git', 'claude-cli'],
  );
  for (const check of report.checks) {
    assert.equal(check.ok, true, check.detail);
    assert.equal(check.fix, undefined);
  }
});

void test('a missing claude alone keeps the report ok', async () => {
  const programs = {...GOOD_PROGRAMS, 'claude --version': undefined};
  const report = await runHealthChecks(deps({exec: fakeExec(programs)}));
  assert.equal(report.ok, true);
});

void test('the report lists every failure at once', async () => {
  const report = await runHealthChecks(
    deps({
      env: {},
      nodeVersion: 'v20.0.0',
      fs: fakeFs({}),
      exec: fakeExec({}),
    }),
  );
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.checks.filter(check => !check.ok).map(check => check.name),
    ['node', 'build', 'factory-home', 'claude-login', 'git', 'claude-cli'],
  );
});

void test('formatCheck prints one line with the mark, finding and fix', () => {
  assert.equal(
    formatCheck({name: 'node', ok: true, level: 'error', detail: 'Node v22'}),
    'PASS node: Node v22',
  );
  assert.equal(
    formatCheck({
      name: 'git',
      ok: false,
      level: 'error',
      detail: 'git not found on PATH',
      fix: 'Install git.',
    }),
    'FAIL git: git not found on PATH Fix: Install git.',
  );
  assert.equal(
    formatCheck({
      name: 'claude-cli',
      ok: false,
      level: 'warning',
      detail: 'missing',
      fix: 'Install it.',
    }),
    'WARN claude-cli: missing Fix: Install it.',
  );
});

const tmpDirs: string[] = [];
after(async () => {
  for (const dir of tmpDirs) await rm(dir, {recursive: true, force: true});
});

void test('the real fs and exec deps report files, folders and exit codes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-health-'));
  tmpDirs.push(dir);
  await mkdir(path.join(dir, 'src', 'sub'), {recursive: true});
  await writeFile(path.join(dir, 'src', 'sub', 'a.ts'), 'x');
  await utimes(path.join(dir, 'src', 'sub', 'a.ts'), 1000, 1000);
  const info = await nodeHealthFs.stat(path.join(dir, 'src', 'sub', 'a.ts'));
  assert.equal(info?.mtimeMs, 1_000_000);
  assert.equal(info?.isDirectory, false);
  assert.equal((await nodeHealthFs.stat(dir))?.isDirectory, true);
  assert.equal(await nodeHealthFs.stat(path.join(dir, 'nope')), undefined);
  assert.ok(
    (await nodeHealthFs.listFiles(path.join(dir, 'src'))).includes(
      path.join('sub', 'a.ts'),
    ),
  );
  assert.deepEqual(await nodeHealthFs.listFiles(path.join(dir, 'nope')), []);
  assert.equal(await nodeHealthFs.isWritable(dir), true);
  assert.equal(await nodeHealthFs.isWritable(path.join(dir, 'nope')), false);
  assert.equal(await nodeHealthFs.readFile(path.join(dir, 'nope')), undefined);
  const exec = nodeHealthExec(process.env);
  assert.deepEqual(await exec(process.execPath, ['-e', 'console.log(1)']), {
    ok: true,
    stdout: '1\n',
    notFound: false,
  });
  const exited = await exec(process.execPath, ['-e', 'process.exit(3)']);
  assert.equal(exited.ok, false);
  assert.equal(exited.notFound, false);
  const missing = await exec('factory-no-such-program', []);
  assert.equal(missing.ok, false);
  assert.equal(missing.notFound, true);
});

function eacces(file: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, stat '${file}'`), {
    code: 'EACCES',
  });
}

void test('a file-system error fails only its own check and keeps all six', async () => {
  const good = fakeFs(GOOD_FILES);
  const report = await runHealthChecks(
    deps({
      env: {FACTORY_HOME: '/root/factory', ANTHROPIC_API_KEY: 'sk-test'},
      fs: {
        ...good,
        async stat(file) {
          if (file.startsWith('/root')) throw eacces(file);
          return good.stat(file);
        },
      },
    }),
  );
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.checks.map(check => check.name),
    ['node', 'build', 'factory-home', 'claude-login', 'git', 'claude-cli'],
  );
  const home = report.checks.find(check => check.name === 'factory-home');
  assert.equal(home?.ok, false);
  assert.equal(home?.level, 'error');
  assert.match(home?.detail ?? '', /^could not check: EACCES.*\/root\/factory/);
  assert.ok(home?.fix);
  assert.equal(
    report.checks.filter(check => !check.ok).length,
    1,
    JSON.stringify(report),
  );
});

void test('every check turns a thrown error into its own failure', async () => {
  const thrower = async () => {
    throw new Error('boom');
  };
  const report = await runHealthChecks(
    deps({
      env: {},
      fs: {
        stat: thrower,
        listFiles: thrower,
        isWritable: thrower,
        readFile: thrower,
      },
      exec: thrower,
    }),
  );
  assert.equal(report.ok, false);
  const failed = report.checks.filter(check => !check.ok);
  assert.deepEqual(
    failed.map(check => check.name),
    ['build', 'factory-home', 'claude-login', 'git', 'claude-cli'],
  );
  for (const check of failed) {
    assert.equal(check.detail, 'could not check: boom');
    assert.ok(check.fix);
  }
  assert.equal(
    report.checks.find(check => check.name === 'claude-cli')?.level,
    'warning',
  );
});

void test('the real fs rethrows a permission error as a failed check', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-health-'));
  tmpDirs.push(dir);
  const locked = path.join(dir, 'locked');
  await mkdir(path.join(locked, 'inner'), {recursive: true});
  await chmod(locked, 0o000);
  try {
    const report = await runHealthChecks(
      deps({
        env: {FACTORY_HOME: path.join(locked, 'inner', 'home')},
        fs: nodeHealthFs,
      }),
    );
    const home = report.checks.find(check => check.name === 'factory-home');
    assert.equal(report.checks.length, 6);
    assert.equal(home?.ok, false, home?.detail);
    assert.equal(report.ok, false);
  } finally {
    await chmod(locked, 0o755);
  }
});
