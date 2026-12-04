import {type ChildProcess, spawn} from 'node:child_process';
import os from 'node:os';

export interface ShellResult {
  exitCode: number;
  output: string;
  durationMs: number;
}

export const KILL_GRACE_MS = 30000;

const liveChildren = new Map<ChildProcess, Promise<void>>();

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      return;
    }
  }
}

function within(exited: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([exited, deadline]).finally(() => clearTimeout(timer));
}

async function stopGroup(
  child: ChildProcess,
  exited: Promise<void>,
  graceMs: number,
): Promise<void> {
  signalGroup(child, 'SIGTERM');
  await within(exited, graceMs);
  signalGroup(child, 'SIGKILL');
}

export async function killAllShellChildren(
  graceMs = KILL_GRACE_MS,
): Promise<void> {
  await Promise.all(
    [...liveChildren].map(([child, exited]) =>
      stopGroup(child, exited, graceMs),
    ),
  );
}

export function liveShellChildCount(): number {
  return liveChildren.size;
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) {
    return 1;
  }
  return 128 + (os.constants.signals[signal] ?? 0);
}

export function runShell(
  command: string,
  opts: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs: number;
    killGraceMs?: number;
  },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const chunks: Buffer[] = [];
    const child = spawn(command, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>(done => {
      child.once('exit', () => done());
      child.once('error', () => done());
    });
    liveChildren.set(child, exited);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void stopGroup(child, exited, opts.killGraceMs ?? KILL_GRACE_MS).then(
        () => {
          child.stdout.destroy();
          child.stderr.destroy();
        },
      );
    }, opts.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', error => {
      liveChildren.delete(child);
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      liveChildren.delete(child);
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - started);
      let output = Buffer.concat(chunks).toString('utf8');
      if (timedOut) {
        const separator = output === '' || output.endsWith('\n') ? '' : '\n';
        output = `${output}${separator}timed out after ${opts.timeoutMs}ms`;
        resolve({exitCode: 124, output, durationMs});
        return;
      }
      resolve({exitCode: code ?? signalExitCode(signal), output, durationMs});
    });
  });
}
