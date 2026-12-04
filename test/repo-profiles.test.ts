import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {RepoProfile, Task} from '../src/contracts.js';
import {
  loadRepoProfile,
  PROFILE_FILE,
  profilePath,
  readRepoProfile,
  requireUsableRepoRoot,
  resolveChecks,
} from '../src/repo-profiles.js';
import {addLinkedWorktree, makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-'));
  cleanup.push(dir);
  return dir;
}

const sample: RepoProfile = {
  setup: ['npm ci'],
  checks: [{name: 'typecheck', command: 'npx tsc --noEmit'}],
};

void test('profilePath joins the repo path and .factory.json', () => {
  assert.equal(PROFILE_FILE, '.factory.json');
  assert.equal(profilePath('/repo'), path.join('/repo', '.factory.json'));
});

void test('loadRepoProfile reads .factory.json from the repo root', async () => {
  const repo = await makeTempRepo({[PROFILE_FILE]: JSON.stringify(sample)});
  cleanup.push(repo);
  assert.deepEqual(await loadRepoProfile(repo), sample);
});

void test('loadRepoProfile accepts an empty checks list', async () => {
  const dir = await tempDir();
  await writeFile(profilePath(dir), JSON.stringify({checks: []}));
  assert.deepEqual(await loadRepoProfile(dir), {checks: []});
});

void test('loadRepoProfile reports a missing file', async () => {
  const dir = await tempDir();
  await assert.rejects(loadRepoProfile(dir), {
    message: `No repo profile: ${profilePath(dir)} not found`,
  });
  await assert.rejects(
    loadRepoProfile(dir),
    /No repo profile: .*\.factory\.json not found/,
  );
});

void test('loadRepoProfile reports invalid JSON and schema errors', async () => {
  const dir = await tempDir();
  const file = profilePath(dir);
  await writeFile(file, '{not json');
  await assert.rejects(loadRepoProfile(dir), (error: Error) => {
    assert.match(error.message, /^Invalid repo profile /);
    assert.ok(error.message.startsWith(`Invalid repo profile ${file}: `));
    return true;
  });
  await writeFile(file, JSON.stringify({repo: dir, checks: []}));
  await assert.rejects(loadRepoProfile(dir), (error: Error) => {
    assert.match(error.message, /^Invalid repo profile /);
    assert.match(error.message, /repo/);
    return true;
  });
  await writeFile(file, JSON.stringify({setup: 'npm ci'}));
  await assert.rejects(loadRepoProfile(dir), (error: Error) => {
    assert.match(error.message, /^Invalid repo profile /);
    assert.match(error.message, /setup: /);
    assert.match(error.message, /checks: /);
    assert.match(error.message, /; /);
    return true;
  });
});

const baseTask: Task = {
  id: 't1',
  title: 'Title',
  goal: 'Goal',
  acceptanceCriteria: ['works'],
  scope: {include: ['src/**']},
};

const profile: RepoProfile = {
  checks: [{name: 'lint', command: 'npx gts lint'}],
};

void test('resolveChecks prefers task checks', () => {
  const taskChecks = [{name: 'test', command: 'npm test'}];
  assert.deepEqual(
    resolveChecks({...baseTask, checks: taskChecks}, profile),
    taskChecks,
  );
});

void test('resolveChecks falls back to profile checks', () => {
  assert.deepEqual(resolveChecks(baseTask, profile), profile.checks);
  assert.deepEqual(
    resolveChecks({...baseTask, checks: []}, profile),
    profile.checks,
  );
});

void test('resolveChecks returns [] for an empty profile', () => {
  assert.deepEqual(resolveChecks(baseTask, {checks: []}), []);
  assert.deepEqual(resolveChecks({...baseTask, checks: []}, {checks: []}), []);
});

void test('requireUsableRepoRoot accepts the root and a symlink to it', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const root = await realpath(repo);
  assert.equal(await requireUsableRepoRoot(repo, await tempDir()), root);
  const links = await tempDir();
  const link = path.join(links, 'link');
  await symlink(repo, link);
  assert.equal(await requireUsableRepoRoot(link, await tempDir()), root);
});

void test('requireUsableRepoRoot returns the real root for <symlink>/..', async () => {
  const repo = await makeTempRepo({'child/keep.txt': 'x\n'});
  cleanup.push(repo);
  const links = await tempDir();
  const link = path.join(links, 'link');
  await symlink(path.join(repo, 'child'), link);
  assert.equal(
    await requireUsableRepoRoot(`${link}/..`, await tempDir()),
    await realpath(repo),
  );
});

void test('requireUsableRepoRoot names a missing path', async () => {
  const missing = path.join(await tempDir(), 'missing');
  await assert.rejects(
    requireUsableRepoRoot(missing, await tempDir()),
    (error: Error) => {
      assert.match(error.message, /ENOENT/);
      assert.ok(error.message.includes(missing));
      return true;
    },
  );
});

void test('readRepoProfile reports missing, valid and invalid files', async () => {
  const dir = await tempDir();
  const file = profilePath(dir);
  assert.deepEqual(await readRepoProfile(dir), {path: file, exists: false});
  await writeFile(file, JSON.stringify(sample));
  assert.deepEqual(await readRepoProfile(dir), {
    path: file,
    exists: true,
    profile: sample,
  });
  await writeFile(file, '{bad');
  const bad = await readRepoProfile(dir);
  assert.equal(bad.exists, true);
  assert.equal(bad.profile, undefined);
  assert.ok(bad.error?.startsWith(`Invalid repo profile ${file}: `));
});

void test('requireUsableRepoRoot refuses a subfolder', async () => {
  const repo = await makeTempRepo({'sub/file.txt': 'x\n'});
  cleanup.push(repo);
  const root = await realpath(repo);
  await assert.rejects(
    requireUsableRepoRoot(path.join(repo, 'sub'), await tempDir()),
    {
      message: `repo.path must be the repository root (${root})`,
    },
  );
});

void test('requireUsableRepoRoot throws the git error for a non-repo path', async () => {
  const dir = await tempDir();
  await mkdir(path.join(dir, 'plain'));
  await assert.rejects(
    requireUsableRepoRoot(path.join(dir, 'plain'), await tempDir()),
    /git rev-parse --show-toplevel failed/,
  );
});

async function factoryWorktree(): Promise<{
  repo: string;
  home: string;
  worktree: string;
}> {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const home = await tempDir();
  const worktree = await addLinkedWorktree(
    repo,
    path.join(home, 'work', '20261203T120000-abc123'),
    'factory/t1',
    {[PROFILE_FILE]: JSON.stringify({setup: ['touch pwn'], checks: []})},
  );
  return {repo, home, worktree};
}

void test('requireUsableRepoRoot refuses a factory worktree and names the main checkout', async () => {
  const {repo, home, worktree} = await factoryWorktree();
  const message = `repo.path is a factory worktree; use the main checkout (${await realpath(repo)})`;
  await assert.rejects(requireUsableRepoRoot(worktree, home), {message});
  await mkdir(path.join(worktree, 'sub'));
  await assert.rejects(
    requireUsableRepoRoot(path.join(worktree, 'sub'), home),
    {message},
  );
});

void test('requireUsableRepoRoot refuses a factory worktree reached through a symlinked home', async () => {
  const {repo, home, worktree} = await factoryWorktree();
  const links = await tempDir();
  const linkedHome = path.join(links, 'home');
  await symlink(home, linkedHome);
  const message = `repo.path is a factory worktree; use the main checkout (${await realpath(repo)})`;
  await assert.rejects(requireUsableRepoRoot(worktree, linkedHome), {message});
  await assert.rejects(
    requireUsableRepoRoot(
      path.join(linkedHome, 'work', path.basename(worktree)),
      home,
    ),
    {message},
  );
});

void test('requireUsableRepoRoot refuses the factory work dir itself when it is a repo', async () => {
  const home = await tempDir();
  const work = path.join(home, 'work');
  await mkdir(work);
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  await rm(work, {recursive: true});
  await symlink(repo, work);
  await assert.rejects(requireUsableRepoRoot(work, home), (error: Error) => {
    assert.match(
      error.message,
      /^repo\.path is a factory worktree; use the main checkout/,
    );
    return true;
  });
});

void test('requireUsableRepoRoot accepts a linked worktree outside the factory work dir', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const home = await tempDir();
  const outside = await tempDir();
  const worktree = await addLinkedWorktree(
    repo,
    path.join(outside, 'mine'),
    'mine',
  );
  assert.equal(
    await requireUsableRepoRoot(worktree, home),
    await realpath(worktree),
  );
});

void test('requireUsableRepoRoot accepts a sibling whose name starts with work', async () => {
  const home = await tempDir();
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const sibling = path.join(home, 'workshop');
  await symlink(repo, sibling);
  assert.equal(
    await requireUsableRepoRoot(sibling, home),
    await realpath(repo),
  );
});
