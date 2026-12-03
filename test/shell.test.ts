import assert from 'node:assert/strict';
import os from 'node:os';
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
    killAllShellChildren();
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
    killAllShellChildren();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('not stopped in 2 s')), 2000);
    });
    const result = await Promise.race([running, deadline]).finally(() =>
      clearTimeout(timer),
    );
    assert.equal(result.exitCode, 137);
    assert.equal(result.output, '');
    assert.equal(liveShellChildCount(), 0);
  } finally {
    killAllShellChildren();
    await running.catch(() => undefined);
  }
});
