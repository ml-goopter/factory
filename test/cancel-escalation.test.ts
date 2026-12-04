import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {
  DEFAULT_SIGKILL_AFTER_MS,
  escalateCancel,
} from '../src/cancel-escalation.js';
import {KILL_GRACE_MS} from '../src/shell.js';
import {lockPath, processStartTime} from '../src/run-lock.js';

const RUN_ID = '20261203T120000-abc123';
const dirs: string[] = [];
const children: number[] = [];

after(async () => {
  for (const pid of children) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function makeRunsDir(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-escalate-'));
  dirs.push(home);
  const runsDir = path.join(home, 'runs');
  await mkdir(path.join(runsDir, RUN_ID), {recursive: true});
  return runsDir;
}

function spawnGroup(script: string): number {
  const child = spawn('sh', ['-c', script], {detached: true, stdio: 'ignore'});
  child.unref();
  assert.ok(child.pid);
  children.push(child.pid);
  return child.pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

async function writeLock(runsDir: string, pid: number): Promise<void> {
  const processStart = await processStartTime(pid);
  assert.ok(processStart);
  await writeFile(
    lockPath(runsDir, RUN_ID),
    JSON.stringify({pid, runId: RUN_ID, processStart}),
  );
}

async function writeCancelled(runsDir: string, at: Date): Promise<string> {
  const file = path.join(runsDir, RUN_ID, 'cancelled.json');
  await writeFile(file, JSON.stringify({at: at.toISOString()}));
  return file;
}

async function startIgnoringTerm(runsDir: string): Promise<number> {
  const pid = spawnGroup('trap "" TERM; sleep 30');
  await new Promise(resolve => setTimeout(resolve, 100));
  await writeLock(runsDir, pid);
  return pid;
}

void test('escalateCancel sends SIGKILL to a cancelled run still alive after sigkillAfterMs', async () => {
  const runsDir = await makeRunsDir();
  const pid = await startIgnoringTerm(runsDir);
  const at = new Date(Date.now() - 500);
  await writeCancelled(runsDir, at);
  const result = await escalateCancel(runsDir, RUN_ID, {
    now: new Date(),
    sigkillAfterMs: 100,
  });
  assert.equal(result, at.getTime());
  assert.equal(await waitGone(pid, 2000), true);
});

void test('escalateCancel does nothing before the deadline and for a cancel older than the run', async () => {
  const runsDir = await makeRunsDir();
  const pid = await startIgnoringTerm(runsDir);
  const at = new Date();
  await writeCancelled(runsDir, at);
  assert.equal(
    await escalateCancel(runsDir, RUN_ID, {now: at, sigkillAfterMs: 10_000}),
    at.getTime(),
  );
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(isAlive(pid), true);

  const old = new Date(Date.now() - 60_000);
  const file = await writeCancelled(runsDir, old);
  await utimes(file, old, old);
  assert.equal(
    await escalateCancel(runsDir, RUN_ID, {
      now: new Date(),
      sigkillAfterMs: 100,
    }),
    undefined,
  );
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(isAlive(pid), true);
  process.kill(-pid, 'SIGKILL');
});

void test('escalateCancel returns undefined when the run is not live', async () => {
  const runsDir = await makeRunsDir();
  await writeCancelled(runsDir, new Date(Date.now() - 60_000));
  assert.equal(
    await escalateCancel(runsDir, RUN_ID, {
      now: new Date(),
      sigkillAfterMs: 100,
    }),
    undefined,
  );
});

void test('the cancel SIGKILL follow-up waits past the shell kill grace', () => {
  assert.equal(DEFAULT_SIGKILL_AFTER_MS, 45000);
  assert.ok(DEFAULT_SIGKILL_AFTER_MS > KILL_GRACE_MS);
});
