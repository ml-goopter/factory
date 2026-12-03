import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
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
  readLiveSpawned,
  recordSpawned,
  releaseRunLockSync,
  spawnedPath,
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

void test('a live lock reads as live under another TZ and locale', async () => {
  const d = await tempRunsDir();
  await acquireRunLock(d, runId);
  const saved = {
    TZ: process.env.TZ,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
  };
  try {
    process.env.TZ = 'Asia/Tokyo';
    process.env.LANG = 'fr_FR.UTF-8';
    process.env.LC_ALL = 'fr_FR.UTF-8';
    assert.ok(await readLiveLock(d, runId));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    releaseRunLockSync(d, runId);
  }
});

void test('acquire leaves only the pid file behind', async () => {
  const d = await tempRunsDir();
  await acquireRunLock(d, runId);
  assert.deepEqual(await readdir(path.join(d, runId)), ['pid']);
  releaseRunLockSync(d, runId);
});

void test('a refused acquire leaves the existing lock untouched', async () => {
  const d = await tempRunsDir();
  await acquireRunLock(d, runId);
  const before = await readFile(lockPath(d, runId), 'utf8');
  await assert.rejects(acquireRunLock(d, runId), /is already running/);
  assert.equal(await readFile(lockPath(d, runId), 'utf8'), before);
  assert.deepEqual(await readdir(path.join(d, runId)), ['pid']);
  releaseRunLockSync(d, runId);
});

void test('an empty pid file is stale', async () => {
  const d = await tempRunsDir();
  const file = lockPath(d, runId);
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, '');
  assert.equal(await readLiveLock(d, runId), undefined);
});

void test('a pid file with the wrong shape is stale', async () => {
  const d = await tempRunsDir();
  const file = lockPath(d, runId);
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, JSON.stringify({pid: 'x'}));
  assert.equal(await readLiveLock(d, runId), undefined);
});

void test('a lock naming another run is stale', async () => {
  const d = await tempRunsDir();
  const start = await processStartTime(process.pid);
  assert.ok(start);
  await writeLock(d, {
    pid: process.pid,
    runId: '20261203T000000-000000',
    processStart: start,
  });
  assert.equal(await readLiveLock(d, runId), undefined);
});

void test('recordSpawned writes pid, processStart and at', async () => {
  const runsDir = await tempRunsDir();
  const at = new Date('2026-12-03T12:00:00.000Z');
  const spawned = await recordSpawned(runsDir, runId, process.pid, at);
  const processStart = await processStartTime(process.pid);
  assert.deepEqual(spawned, {
    pid: process.pid,
    processStart,
    at: at.toISOString(),
  });
  assert.deepEqual(
    JSON.parse(await readFile(spawnedPath(runsDir, runId), 'utf8')),
    spawned,
  );
  assert.deepEqual(await readLiveSpawned(runsDir, runId), spawned);
});

void test('spawnedPath is runs/<runId>/spawned.json', () => {
  assert.equal(
    spawnedPath('/h/runs', runId),
    path.join('/h/runs', runId, 'spawned.json'),
  );
});

void test('recordSpawned skips a pid that is already gone', async () => {
  const runsDir = await tempRunsDir();
  assert.equal(
    await recordSpawned(runsDir, runId, await deadPid(), new Date()),
    undefined,
  );
  assert.equal(await exists(spawnedPath(runsDir, runId)), false);
});

void test('a spawned.json with a dead pid is not live', async () => {
  const runsDir = await tempRunsDir();
  await mkdir(path.join(runsDir, runId), {recursive: true});
  await writeFile(
    spawnedPath(runsDir, runId),
    JSON.stringify({
      pid: await deadPid(),
      processStart: 'Mon Jan  1 00:00:00 2001',
      at: new Date().toISOString(),
    }),
  );
  assert.equal(await readLiveSpawned(runsDir, runId), undefined);
});

void test('a spawned.json with another start time is not live', async () => {
  const runsDir = await tempRunsDir();
  await mkdir(path.join(runsDir, runId), {recursive: true});
  await writeFile(
    spawnedPath(runsDir, runId),
    JSON.stringify({
      pid: process.pid,
      processStart: 'Mon Jan  1 00:00:00 2001',
      at: new Date().toISOString(),
    }),
  );
  assert.equal(await readLiveSpawned(runsDir, runId), undefined);
});

void test('a missing or unparsable spawned.json is not live', async () => {
  const runsDir = await tempRunsDir();
  assert.equal(await readLiveSpawned(runsDir, runId), undefined);
  await mkdir(path.join(runsDir, runId), {recursive: true});
  await writeFile(spawnedPath(runsDir, runId), 'not json');
  assert.equal(await readLiveSpawned(runsDir, runId), undefined);
});
