import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  killAllShellChildren,
  liveShellChildCount,
  runShell,
} from '../src/shell.js';

void test('a running command is counted and removed after close', async () => {
  const running = runShell('sleep 0.3', {
    cwd: os.tmpdir(),
    timeoutMs: 10000,
  });
  try {
    assert.equal(liveShellChildCount(), 1);
    const result = await running;
    assert.equal(result.exitCode, 0);
    assert.equal(liveShellChildCount(), 0);
  } finally {
    await killAllShellChildren();
    await running.catch(() => undefined);
  }
});

void test('killAllShellChildren stops a running command and its children', async () => {
  const running = runShell('sleep 30 & sleep 30; wait', {
    cwd: os.tmpdir(),
    timeoutMs: 60000,
  });
  try {
    assert.equal(liveShellChildCount(), 1);
    void killAllShellChildren();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('not stopped in 2 s')), 2000);
    });
    const result = await Promise.race([running, deadline]).finally(() =>
      clearTimeout(timer),
    );
    assert.equal(result.exitCode, 143);
    assert.equal(result.output, '');
    assert.equal(liveShellChildCount(), 0);
  } finally {
    await killAllShellChildren();
    await running.catch(() => undefined);
  }
});

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'factory-shell-'));
}

void test('a timed-out command gets SIGTERM and can clean up', async () => {
  const dir = await tempDir();
  try {
    const result = await runShell(
      "trap 'echo cleaned > marker; exit 3' TERM; sleep 5 & wait",
      {cwd: dir, timeoutMs: 300},
    );
    assert.equal(result.exitCode, 124);
    assert.equal(await readFile(path.join(dir, 'marker'), 'utf8'), 'cleaned\n');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

void test('a timed-out command that ignores SIGTERM is killed after the grace', async () => {
  const dir = await tempDir();
  try {
    const started = performance.now();
    const result = await runShell("trap '' TERM; sleep 5 & wait", {
      cwd: dir,
      timeoutMs: 200,
      killGraceMs: 300,
    });
    assert.equal(result.exitCode, 124);
    assert.ok(performance.now() - started < 3000);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

void test('killAllShellChildren lets a command clean up on SIGTERM', async () => {
  const dir = await tempDir();
  const running = runShell(
    "trap 'echo cleaned > marker; exit 3' TERM; sleep 5 & wait",
    {cwd: dir, timeoutMs: 60000},
  );
  try {
    await new Promise(resolve => setTimeout(resolve, 200));
    await killAllShellChildren();
    const result = await running;
    assert.equal(result.exitCode, 3);
    assert.equal(await readFile(path.join(dir, 'marker'), 'utf8'), 'cleaned\n');
  } finally {
    await running.catch(() => undefined);
    await rm(dir, {recursive: true, force: true});
  }
});

void test('killAllShellChildren kills a command that ignores SIGTERM after the grace', async () => {
  const running = runShell("trap '' TERM; sleep 5 & wait", {
    cwd: os.tmpdir(),
    timeoutMs: 60000,
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 200));
    const started = performance.now();
    await killAllShellChildren(300);
    const result = await running;
    assert.equal(result.exitCode, 137);
    assert.ok(performance.now() - started < 3000);
  } finally {
    await running.catch(() => undefined);
  }
});

void test('a timed-out compound command keeps the grace for its script cleanup', async () => {
  const dir = await tempDir();
  try {
    const script = path.join(dir, 'slow-cleanup.sh');
    await writeFile(
      script,
      [
        '#!/bin/sh',
        "trap 'sleep 1; echo cleaned > marker' EXIT",
        "trap 'exit 3' TERM",
        'sleep 30 &',
        'wait',
        '',
      ].join('\n'),
    );
    await chmod(script, 0o755);
    const result = await runShell('cd . && ./slow-cleanup.sh', {
      cwd: dir,
      timeoutMs: 300,
      killGraceMs: 5000,
    });
    assert.equal(result.exitCode, 124);
    assert.equal(await readFile(path.join(dir, 'marker'), 'utf8'), 'cleaned\n');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
