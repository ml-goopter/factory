import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {chmod, mkdir, mkdtemp, rm, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  branchExists,
  collectChangeSet,
  commitAll,
  createWorktree,
  git,
  inScope,
  resolveCommit,
} from '../src/git.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function setup(): Promise<{repo: string; worktree: string}> {
  const repo = await makeTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'README.md': '# Readme\n',
  });
  cleanup.push(repo, `${repo}-wt`);
  const worktree = `${repo}-wt`;
  await createWorktree(repo, 'main', 'factory/t1', worktree);
  return {repo, worktree};
}

async function makeChanges(worktree: string): Promise<void> {
  await writeFile(path.join(worktree, 'src/a.ts'), 'export const a = 2;\n');
  await writeFile(path.join(worktree, 'src/new.ts'), 'export const b = 3;\n');
  await unlink(path.join(worktree, 'README.md'));
}

void test('createWorktree checks out the new branch', async () => {
  const {worktree} = await setup();
  const current = await git(worktree, ['branch', '--show-current']);
  assert.equal(current.trim(), 'factory/t1');
});

void test('collectChangeSet reports modified, added and deleted files', async () => {
  const {worktree} = await setup();
  await makeChanges(worktree);
  const changes = await collectChangeSet(worktree, 'main', {
    include: ['**'],
  });
  const files = [...changes.files].sort((x, y) => x.path.localeCompare(y.path));
  assert.deepEqual(files, [
    {path: 'README.md', status: 'deleted'},
    {path: 'src/a.ts', status: 'modified'},
    {path: 'src/new.ts', status: 'added'},
  ]);
  assert.match(changes.diff, /src\/new\.ts/);
  assert.deepEqual(changes.outOfScope, []);
});

void test('collectChangeSet reports files outside include', async () => {
  const {worktree} = await setup();
  await makeChanges(worktree);
  const changes = await collectChangeSet(worktree, 'main', {
    include: ['src/**'],
  });
  assert.deepEqual(changes.outOfScope, ['README.md']);
});

void test('collectChangeSet reports excluded files', async () => {
  const {worktree} = await setup();
  await makeChanges(worktree);
  const changes = await collectChangeSet(worktree, 'main', {
    include: ['src/**'],
    exclude: ['src/new.ts'],
  });
  assert.deepEqual([...changes.outOfScope].sort(), ['README.md', 'src/new.ts']);
});

void test('collectChangeSet reports a rename as deleted plus added', async () => {
  const {worktree} = await setup();
  await git(worktree, ['mv', 'src/a.ts', 'src/renamed.ts']);
  const changes = await collectChangeSet(worktree, 'main', {
    include: ['**'],
  });
  const files = [...changes.files].sort((x, y) => x.path.localeCompare(y.path));
  assert.deepEqual(files, [
    {path: 'src/a.ts', status: 'deleted'},
    {path: 'src/renamed.ts', status: 'added'},
  ]);
});

void test('inScope applies include and exclude globs', () => {
  const scope = {include: ['src/**'], exclude: ['src/gen/**']};
  assert.equal(inScope('src/a.ts', scope), true);
  assert.equal(inScope('src/gen/x.ts', scope), false);
  assert.equal(inScope('README.md', scope), false);
});

void test('inScope rejects .factory.json even with include **', () => {
  assert.equal(inScope('.factory.json', {include: ['**']}), false);
  assert.equal(inScope('.factory.json', {include: ['.factory.json']}), false);
});

void test('inScope rejects case variants and paths under .factory.json', () => {
  for (const file of [
    '.Factory.json',
    '.FACTORY.JSON',
    '.factory.json/x',
    '.FACTORY.JSON/x',
    '.factory.j\u017Fon',
    '.factory.j\u017Fon/x',
  ]) {
    assert.equal(inScope(file, {include: ['**']}), false, file);
  }
});

void test('inScope keeps sub/.factory.json under include **', () => {
  assert.equal(inScope('sub/.factory.json', {include: ['**']}), true);
});

void test('inScope matches dotfiles', () => {
  assert.equal(inScope('.gitignore', {include: ['**']}), true);
  assert.equal(inScope('src/.env', {include: ['src/**']}), true);
  assert.equal(
    inScope('src/.env', {include: ['src/**'], exclude: ['**/.env']}),
    false,
  );
});

void test('commitAll commits untracked files and returns the sha', async () => {
  const {worktree} = await setup();
  await makeChanges(worktree);
  const sha = await commitAll(worktree, 'Apply task');
  assert.match(sha, /^[0-9a-f]{40}$/);
  const stat = await git(worktree, ['show', '--stat', 'HEAD']);
  assert.match(stat, /src\/new\.ts/);
  const head = await git(worktree, ['rev-parse', 'HEAD']);
  assert.equal(head.trim(), sha);
});

const HOOKS = [
  'pre-commit',
  'commit-msg',
  'prepare-commit-msg',
  'post-commit',
  'reference-transaction',
  'post-index-change',
  'post-checkout',
];

async function installHooks(dir: string, markerDir: string): Promise<string[]> {
  await mkdir(dir, {recursive: true});
  const markers: string[] = [];
  for (const name of HOOKS) {
    const marker = path.join(markerDir, `${name}-ran`);
    markers.push(marker);
    const hook = path.join(dir, name);
    await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    await chmod(hook, 0o755);
  }
  return markers;
}

async function runFactoryGitCalls(repo: string): Promise<void> {
  const worktree = `${repo}-wt`;
  cleanup.push(worktree);
  await createWorktree(repo, 'main', 'factory/t1', worktree);
  await makeChanges(worktree);
  await collectChangeSet(worktree, 'main', {include: ['**']});
  const sha = await commitAll(worktree, 'Apply task');
  assert.match(sha, /^[0-9a-f]{40}$/);
}

void test('factory git calls skip every hook in .git/hooks', async () => {
  const repo = await makeTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'README.md': '# Readme\n',
  });
  cleanup.push(repo);
  const markers = await installHooks(path.join(repo, '.git', 'hooks'), repo);
  await runFactoryGitCalls(repo);
  for (const marker of markers) {
    assert.equal(existsSync(marker), false, marker);
  }
});

void test('factory git calls skip hooks in a tracked core.hooksPath folder', async () => {
  const repo = await makeTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'README.md': '# Readme\n',
  });
  cleanup.push(repo);
  const markers = await installHooks(path.join(repo, '.husky'), repo);
  await git(repo, ['add', '.husky']);
  await git(repo, ['commit', '-m', 'Add hooks']);
  await git(repo, ['config', 'core.hooksPath', '.husky']);
  await runFactoryGitCalls(repo);
  for (const marker of markers) {
    assert.equal(existsSync(marker), false, marker);
  }
});

void test('resolveCommit returns the commit sha of a ref', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const sha = await resolveCommit(repo, 'main');
  assert.match(sha, /^[0-9a-f]{40}$/);
});

void test('resolveCommit reports an unknown ref as not found', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  await assert.rejects(resolveCommit(repo, 'nope'), {
    message: 'Base ref nope not found',
  });
});

void test('resolveCommit propagates the error for a path outside a repo', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-norepo-'));
  cleanup.push(dir);
  await assert.rejects(resolveCommit(dir, 'main'), /not a git repository/i);
});

void test('resolveCommit propagates the error for a missing path', async () => {
  const dir = path.join(os.tmpdir(), 'factory-missing-path-does-not-exist');
  await assert.rejects(resolveCommit(dir, 'main'), (error: Error) => {
    assert.doesNotMatch(error.message, /Base ref main not found/);
    return true;
  });
});

void test('branchExists detects existing branches', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  assert.equal(await branchExists(repo, 'main'), true);
  assert.equal(await branchExists(repo, 'factory/nope'), false);
});

void test('git rejects with stderr on failure', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  await assert.rejects(
    git(repo, ['rev-parse', 'nope-ref']),
    /unknown revision|ambiguous argument/,
  );
});

async function lockRepo(): Promise<{repo: string; sha: string; lock: string}> {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo, `${repo}-wt`);
  const sha = await resolveCommit(repo, 'main');
  const refsDir = path.join(repo, '.git', 'refs', 'heads', 'factory');
  await mkdir(refsDir, {recursive: true});
  const lock = path.join(refsDir, 't1.lock');
  await writeFile(lock, '');
  return {repo, sha, lock};
}

void test('createWorktree retries while a ref lock exists', async () => {
  const {repo, sha, lock} = await lockRepo();
  const timer = setTimeout(() => {
    void rm(lock, {force: true});
  }, 250);
  try {
    await createWorktree(repo, sha, 'factory/t1', `${repo}-wt`);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(await branchExists(repo, 'factory/t1'), true);
});

void test('createWorktree gives up after the retries', async () => {
  const {repo, sha} = await lockRepo();
  const started = Date.now();
  await assert.rejects(
    createWorktree(repo, sha, 'factory/t1', `${repo}-wt`),
    /\.lock/,
  );
  assert.ok(Date.now() - started >= 1400);
});

void test('non-lock errors are not retried', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo, `${repo}-wt`);
  const started = Date.now();
  await assert.rejects(
    createWorktree(repo, '0'.repeat(40), 'factory/t1', `${repo}-wt`),
  );
  assert.ok(Date.now() - started < 150);
});
