import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  acquireRunLock,
  lockPath,
  processStartTime,
  readLiveLock,
  releaseRunLockSync,
} from '../src/run-lock.js';

const runId = '20261203T000000-abcdef';
const dirs: string[] = [];

async function tempRunsDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-lock-'));
  dirs.push(dir);
  return path.join(dir, 'runs');
}

after(async () => {
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function deadPid(): Promise<number> {
  const child = spawn('true');
  await once(child, 'exit');
  assert.ok(child.pid);
  return child.pid;
}

async function writeLock(
  runsDir: string,
  lock: {pid: number; runId: string; processStart: string},
): Promise<void> {
  const file = lockPath(runsDir, runId);
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, JSON.stringify(lock));
}

async function readLockFile(runsDir: string): Promise<unknown> {
  return JSON.parse(await readFile(lockPath(runsDir, runId), 'utf8'));
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

void test('lockPath is runs/<runId>/pid', () => {
  assert.equal(lockPath('/r', runId), path.join('/r', runId, 'pid'));
});

void test('acquire writes pid, runId and processStart', async () => {
  const d = await tempRunsDir();
  const lock = await acquireRunLock(d, runId);
  const start = await processStartTime(process.pid);
  assert.ok(start);
  assert.deepEqual(lock, {pid: process.pid, runId, processStart: start});
  assert.deepEqual(await readLockFile(d), lock);
  releaseRunLockSync(d, runId);
});

void test('second acquire while live throws', async () => {
  const d = await tempRunsDir();
  await acquireRunLock(d, runId);
  await assert.rejects(
    acquireRunLock(d, runId),
    /Run 20261203T000000-abcdef is already running/,
  );
  releaseRunLockSync(d, runId);
});

void test('stale lock from a dead pid is replaced', async () => {
  const d = await tempRunsDir();
  await writeLock(d, {pid: await deadPid(), runId, processStart: 'x'});
  await acquireRunLock(d, runId);
  const file = (await readLockFile(d)) as {pid: number};
  assert.equal(file.pid, process.pid);
  releaseRunLockSync(d, runId);
});

void test('reused pid with another start time is stale', async () => {
  const d = await tempRunsDir();
  await writeLock(d, {
    pid: process.pid,
    runId,
    processStart: 'Mon Jan  1 00:00:00 2001',
  });
  assert.equal(await readLiveLock(d, runId), undefined);
});

void test('unparsable lock is stale', async () => {
  const d = await tempRunsDir();
  const file = lockPath(d, runId);
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, 'not json');
  assert.equal(await readLiveLock(d, runId), undefined);
});

void test('processStartTime is undefined for a dead pid', async () => {
  assert.equal(await processStartTime(await deadPid()), undefined);
});

void test('release removes only our own lock', async () => {
  const d = await tempRunsDir();
  await acquireRunLock(d, runId);
  releaseRunLockSync(d, runId);
  assert.equal(await exists(lockPath(d, runId)), false);
  const other = await deadPid();
  await writeLock(d, {pid: other, runId, processStart: 'x'});
  releaseRunLockSync(d, runId);
  assert.equal(await exists(lockPath(d, runId)), true);
});
