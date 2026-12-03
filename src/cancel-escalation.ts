import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';

import {z} from 'zod';

import {readLiveLock, readLiveSpawned} from './run-lock.js';
import {runDir} from './run-store.js';

export const DEFAULT_SIGKILL_AFTER_MS = 10_000;

export interface LiveProcess {
  pid: number;
  startedFile: string;
}

async function mtimeMs(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export function sendSignal(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
    return false;
  }
}

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (!sendSignal(-pid, signal)) {
    sendSignal(pid, signal);
  }
}

export async function readLiveProcess(
  runsDir: string,
  runId: string,
): Promise<LiveProcess | undefined> {
  const lock = await readLiveLock(runsDir, runId);
  const spawned = await readLiveSpawned(runsDir, runId);
  if (spawned && (!lock || lock.pid === spawned.pid)) {
    return {pid: spawned.pid, startedFile: 'spawned.json'};
  }
  return lock ? {pid: lock.pid, startedFile: 'pid'} : undefined;
}

export async function cancelledAt(
  runsDir: string,
  runId: string,
  live: LiveProcess,
): Promise<number | undefined> {
  const dir = runDir(runsDir, runId);
  const cancelTime = await mtimeMs(path.join(dir, 'cancelled.json'));
  const startTime = await mtimeMs(path.join(dir, live.startedFile));
  if (cancelTime === undefined || startTime === undefined) {
    return undefined;
  }
  if (cancelTime < startTime) {
    return undefined;
  }
  try {
    const parsed = z
      .object({at: z.string()})
      .safeParse(
        JSON.parse(await readFile(path.join(dir, 'cancelled.json'), 'utf8')),
      );
    const at = parsed.success ? Date.parse(parsed.data.at) : NaN;
    return Number.isNaN(at) ? cancelTime : at;
  } catch {
    return cancelTime;
  }
}

export async function escalateCancel(
  runsDir: string,
  runId: string,
  opts: {now: Date; sigkillAfterMs: number},
): Promise<number | undefined> {
  const live = await readLiveProcess(runsDir, runId);
  if (!live) {
    return undefined;
  }
  const at = await cancelledAt(runsDir, runId, live);
  if (at !== undefined && opts.now.getTime() - at >= opts.sigkillAfterMs) {
    signalGroup(live.pid, 'SIGKILL');
  }
  return at;
}
