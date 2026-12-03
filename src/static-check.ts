import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {minimatch} from 'minimatch';

import type {
  ChangeSet,
  StaticCheck,
  StaticCheckOutcome,
  StaticCheckRequest,
  StaticCheckResponse,
} from './contracts.js';
import {collectChangeSet} from './git.js';
import {runShell} from './shell.js';

const DEFAULT_TIMEOUT_MS = 300000;
const TAIL_LINES = 200;

function tail(output: string): string {
  const lines = output.split('\n');
  const trailing = lines.at(-1) === '' ? 1 : 0;
  const keep = TAIL_LINES + trailing;
  return lines.length > keep ? lines.slice(-keep).join('\n') : output;
}

function applies(check: StaticCheck, changes: ChangeSet): boolean {
  const when = check.when;
  if (!when) {
    return true;
  }
  return changes.files.some(file =>
    when.some(glob => minimatch(file.path, glob, {dot: true})),
  );
}

function changedList(changes: ChangeSet): string {
  return changes.files.map(file => `${file.path}\n`).join('');
}

async function runCommand(
  name: string,
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<StaticCheckOutcome> {
  const result = await runShell(command, {cwd, env, timeoutMs});
  return {
    name,
    command,
    exitCode: result.exitCode,
    outputTail: tail(result.output),
    durationMs: result.durationMs,
  };
}

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function scopeOutcome(outOfScope: string[]): StaticCheckOutcome {
  return {
    name: 'scope',
    command: 'scope check',
    exitCode: 1,
    outputTail:
      'Files changed outside the task scope:\n' + outOfScope.join('\n'),
    durationMs: 0,
  };
}

export async function runSetup(
  worktreePath: string,
  commands: string[],
): Promise<StaticCheckOutcome[]> {
  const outcomes: StaticCheckOutcome[] = [];
  for (const command of commands) {
    const outcome = await runCommand(
      command,
      command,
      worktreePath,
      baseEnv(),
      DEFAULT_TIMEOUT_MS,
    );
    outcomes.push(outcome);
    if (outcome.exitCode !== 0) {
      break;
    }
  }
  return outcomes;
}

export async function runStaticCheck(
  req: StaticCheckRequest,
): Promise<StaticCheckResponse> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-check-'));
  const listFile = path.join(dir, 'changed-files');
  try {
    const before = await collectChangeSet(
      req.worktreePath,
      req.baseRef,
      req.scope,
    );
    if (before.outOfScope.length > 0) {
      return {
        passed: false,
        changes: before,
        outcomes: [scopeOutcome(before.outOfScope)],
      };
    }
    const applicable = req.checks.filter(check => applies(check, before));
    const envFor = (check: StaticCheck): Record<string, string> => ({
      ...baseEnv(),
      ...check.env,
      FACTORY_WORKTREE: req.worktreePath,
      FACTORY_BASE_REF: req.baseRef,
      FACTORY_ROUND: String(req.round),
      FACTORY_CHANGED_FILES: listFile,
    });
    await writeFile(listFile, changedList(before));
    for (const check of applicable) {
      if (check.fix) {
        await runShell(check.fix, {
          cwd: req.worktreePath,
          env: envFor(check),
          timeoutMs: check.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        });
      }
    }
    const changes = await collectChangeSet(
      req.worktreePath,
      req.baseRef,
      req.scope,
    );
    await writeFile(listFile, changedList(changes));
    const outcomes: StaticCheckOutcome[] = [];
    for (const check of applicable) {
      outcomes.push(
        await runCommand(
          check.name,
          check.command,
          req.worktreePath,
          envFor(check),
          check.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ),
      );
    }
    if (changes.outOfScope.length > 0) {
      outcomes.push(scopeOutcome(changes.outOfScope));
    }
    const passed = outcomes.every(outcome => outcome.exitCode === 0);
    return {passed, changes, outcomes};
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
