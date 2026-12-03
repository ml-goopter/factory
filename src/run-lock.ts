import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFileSync, rmSync} from 'node:fs';
import {link, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

import {z} from 'zod';

const execFileAsync = promisify(execFile);

export interface RunLock {
  pid: number;
  runId: string;
  processStart: string;
}

const RunLockSchema = z.object({
  pid: z.number().int().positive(),
  runId: z.string(),
  processStart: z.string(),
});

export function lockPath(runsDir: string, runId: string): string {
  return path.join(runsDir, runId, 'pid');
}

export async function processStartTime(
  pid: number,
): Promise<string | undefined> {
  try {
    const {stdout} = await execFileAsync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      {env: {...process.env, LC_ALL: 'C', TZ: 'UTC'}},
    );
    const start = stdout.trim();
    return start === '' ? undefined : start;
  } catch {
    return undefined;
  }
}

function parseLock(text: string, runId: string): RunLock | undefined {
  try {
    const parsed = RunLockSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.runId === runId
      ? parsed.data
      : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readLiveLock(
  runsDir: string,
  runId: string,
): Promise<RunLock | undefined> {
  let text: string;
  try {
    text = await readFile(lockPath(runsDir, runId), 'utf8');
  } catch {
    return undefined;
  }
  const lock = parseLock(text, runId);
  if (!lock || !isAlive(lock.pid)) {
    return undefined;
  }
  const start = await processStartTime(lock.pid);
  return start !== undefined && start === lock.processStart ? lock : undefined;
}

async function writeLockFile(file: string, lock: RunLock): Promise<boolean> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(lock) + '\n');
    await link(tmp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    await rm(tmp, {force: true});
  }
}

export async function acquireRunLock(
  runsDir: string,
  runId: string,
): Promise<RunLock> {
  const processStart = await processStartTime(process.pid);
  if (processStart === undefined) {
    throw new Error(`Cannot read start time of process ${process.pid}`);
  }
  const lock: RunLock = {pid: process.pid, runId, processStart};
  const file = lockPath(runsDir, runId);
  await mkdir(path.dirname(file), {recursive: true});
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await writeLockFile(file, lock)) {
      return lock;
    }
    if (attempt === 1 || (await readLiveLock(runsDir, runId))) {
      break;
    }
    await rm(file, {force: true});
  }
  throw new Error(`Run ${runId} is already running`);
}

export function releaseRunLockSync(runsDir: string, runId: string): void {
  const file = lockPath(runsDir, runId);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  if (parseLock(text, runId)?.pid === process.pid) {
    rmSync(file, {force: true});
  }
}
