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
  TestSpec,
} from './contracts.js';
import {collectChangeSet, git, inScope} from './git.js';
import {runShell} from './shell.js';
import {
  DEFAULT_TEST_TIMEOUT_MS,
  fillTestCommand,
  testRunSlot,
  validateSuites,
} from './test-spec.js';

const DEFAULT_TIMEOUT_MS = 300000;
const TAIL_LINES = 200;

export function tail(output: string): string {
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

interface CheckContext {
  worktreePath: string;
  baseRef: string;
  round: number;
}

function factoryEnv(
  ctx: CheckContext,
  changedFilesPath?: string,
): Record<string, string> {
  const env: Record<string, string> = {
    FACTORY_WORKTREE: ctx.worktreePath,
    FACTORY_BASE_REF: ctx.baseRef,
    FACTORY_ROUND: String(ctx.round),
  };
  if (changedFilesPath !== undefined) {
    env.FACTORY_CHANGED_FILES = changedFilesPath;
  }
  return env;
}

type TestContext = CheckContext & {runId: string};

function testVars(
  ctx: TestContext,
  changedFilesPath?: string,
): Record<string, string> {
  return {
    ...factoryEnv(ctx, changedFilesPath),
    FACTORY_RUN_ID: ctx.runId,
    FACTORY_RUN_SLOT: testRunSlot(ctx.runId),
  };
}

export function testEnv(
  spec: TestSpec,
  ctx: TestContext,
  changedFilesPath?: string,
): Record<string, string> {
  return {...baseEnv(), ...spec.env, ...testVars(ctx, changedFilesPath)};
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

type TestGate = NonNullable<StaticCheckRequest['tests']>;

function gateSuites(
  tests: TestGate,
  changes: ChangeSet,
  scope: StaticCheckRequest['scope'],
): {suites: string[]; notes: string[]} {
  const changed = new Set(changes.files.map(file => file.path));
  const suites = new Set(tests.suites);
  const notes: string[] = [];
  for (const {suite, file} of tests.agentSuites) {
    if (changed.has(file) && inScope(file, scope)) {
      suites.add(suite);
    } else if (!suites.has(suite)) {
      notes.push(`Not gated: ${suite} (${file} not changed in scope)`);
    }
  }
  return {suites: [...suites], notes};
}

function withNotes(notes: string[], output: string): string {
  return notes.map(note => `${note}\n`).join('') + output;
}

export type SnapshotRecorder = (tree: string | undefined) => Promise<void>;

export async function restoreWorktree(
  worktreePath: string,
  tree: string,
): Promise<string[]> {
  await git(worktreePath, ['add', '-A']);
  const changed = await git(worktreePath, [
    'diff-index',
    '--cached',
    '--no-renames',
    '--name-only',
    '-z',
    tree,
  ]);
  const paths = changed.split('\0').filter(file => file !== '');
  if (paths.length > 0) {
    await git(worktreePath, ['read-tree', tree]);
    await git(worktreePath, ['checkout-index', '-a', '-f']);
    await git(worktreePath, ['clean', '-ffd']);
  }
  return paths;
}

export async function keepWorktree<T>(
  worktreePath: string,
  run: () => Promise<T>,
  snapshot?: SnapshotRecorder,
): Promise<{result: T; changed: string[]}> {
  await git(worktreePath, ['add', '-A']);
  const tree = (await git(worktreePath, ['write-tree'])).trim();
  await snapshot?.(tree);
  const result = await run();
  const changed = await restoreWorktree(worktreePath, tree);
  await snapshot?.(undefined);
  return {result, changed};
}

async function runTestGate(
  req: StaticCheckRequest,
  tests: TestGate,
  changes: ChangeSet,
  listFile: string,
  snapshot?: SnapshotRecorder,
): Promise<StaticCheckOutcome | undefined> {
  const {suites, notes} = gateSuites(tests, changes, req.scope);
  if (suites.length === 0) {
    return undefined;
  }
  const valid = validateSuites(tests.spec, suites);
  if (!valid.ok) {
    return {
      name: 'tests',
      command: tests.spec.command,
      exitCode: 1,
      outputTail: tail(withNotes(notes, valid.error)),
      durationMs: 0,
    };
  }
  const {result: outcome, changed} = await keepWorktree(
    req.worktreePath,
    () =>
      runCommand(
        'tests',
        fillTestCommand(tests.spec, suites),
        req.worktreePath,
        testEnv(tests.spec, {...req, runId: tests.runId}, listFile),
        tests.spec.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      ),
    snapshot,
  );
  outcome.outputTail = tail(withNotes(notes, outcome.outputTail));
  if (changed.length > 0) {
    const separator =
      outcome.outputTail === '' || outcome.outputTail.endsWith('\n')
        ? ''
        : '\n';
    outcome.outputTail = `${outcome.outputTail}${separator}Test command changed the worktree:\n${changed.join('\n')}`;
    if (outcome.exitCode === 0) {
      outcome.exitCode = 1;
    }
  }
  return outcome;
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
  opts: {snapshot?: SnapshotRecorder} = {},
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
      ...factoryEnv(req, listFile),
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
    if (
      req.tests &&
      changes.files.length > 0 &&
      outcomes.every(outcome => outcome.exitCode === 0)
    ) {
      const tests = await runTestGate(
        req,
        req.tests,
        changes,
        listFile,
        opts.snapshot,
      );
      if (tests) {
        outcomes.push(tests);
      }
    }
    const passed = outcomes.every(outcome => outcome.exitCode === 0);
    return {passed, changes, outcomes};
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
