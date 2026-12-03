import {type ChildProcess, spawn} from 'node:child_process';
import os from 'node:os';

export interface ShellResult {
  exitCode: number;
  output: string;
  durationMs: number;
}

const liveChildren = new Set<ChildProcess>();

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      return;
    }
  }
}

export function killAllShellChildren(): void {
  for (const child of liveChildren) {
    killGroup(child);
  }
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
  opts: {cwd: string; env?: Record<string, string>; timeoutMs: number},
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
    liveChildren.add(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
      child.stdout.destroy();
      child.stderr.destroy();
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
