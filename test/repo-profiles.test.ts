import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {z} from 'zod';

import type {RepoProfile, Task} from '../src/contracts.js';
import {loadRepoProfile, resolveChecks} from '../src/repo-profiles.js';

const cleanup: string[] = [];
let reposDir: string;
let alphaRepo: string;

const alphaProfile = (repo: string): RepoProfile => ({
  repo,
  setup: ['npm ci'],
  checks: [{name: 'typecheck', command: 'npx tsc --noEmit'}],
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-'));
  cleanup.push(dir);
  return dir;
}

before(async () => {
  reposDir = await tempDir();
  alphaRepo = await tempDir();
  await writeFile(
    path.join(reposDir, 'alpha.json'),
    JSON.stringify(alphaProfile(alphaRepo)),
  );
  await writeFile(
    path.join(reposDir, 'beta.json'),
    JSON.stringify({
      repo: '/somewhere/else/beta',
      checks: [{name: 'lint', command: 'npx gts lint'}],
    }),
  );
  await writeFile(path.join(reposDir, 'notes.txt'), 'not a profile');
});

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

void test('loadRepoProfile matches an exact absolute path', async () => {
  const profile = await loadRepoProfile(reposDir, alphaRepo);
  assert.deepEqual(profile, alphaProfile(alphaRepo));
});

void test('loadRepoProfile matches a path with a trailing slash', async () => {
  const profile = await loadRepoProfile(reposDir, alphaRepo + '/');
  assert.equal(profile.repo, alphaRepo);
});

void test('loadRepoProfile matches a path relative to cwd', async () => {
  const relative = path.relative(process.cwd(), alphaRepo);
  assert.ok(!path.isAbsolute(relative));
  const profile = await loadRepoProfile(reposDir, relative);
  assert.equal(profile.repo, alphaRepo);
});

void test('loadRepoProfile throws for an unknown path', async () => {
  await assert.rejects(loadRepoProfile(reposDir, '/no/such/repo/'), {
    message: 'No repo profile for /no/such/repo',
  });
});

void test('loadRepoProfile throws a zod error for an invalid profile', async () => {
  const dir = await tempDir();
  await writeFile(
    path.join(dir, 'good.json'),
    JSON.stringify(alphaProfile(alphaRepo)),
  );
  await writeFile(
    path.join(dir, 'bad.json'),
    JSON.stringify({repo: '/repo/without/checks'}),
  );
  await assert.rejects(loadRepoProfile(dir, alphaRepo), z.ZodError);
});

const baseTask: Task = {
  id: 't1',
  title: 'Title',
  goal: 'Goal',
  acceptanceCriteria: ['works'],
  scope: {include: ['src/**']},
};

const profile: RepoProfile = {
  repo: '/repo',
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

void test('resolveChecks throws when no checks exist', () => {
  assert.throws(
    () => resolveChecks({...baseTask, checks: []}, {...profile, checks: []}),
    {message: 'Repo /repo has no static checks'},
  );
});
