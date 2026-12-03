import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {minimatch} from 'minimatch';

import type {ChangeSet, Task} from './contracts.js';

const MAX_BUFFER = 256 * 1024 * 1024;

class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | undefined,
  ) {
    super(message);
  }
}

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', ...args],
      {cwd, maxBuffer: MAX_BUFFER},
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          const exitCode =
            typeof error.code === 'number' ? error.code : undefined;
          reject(
            new GitError(`git ${args.join(' ')} failed: ${detail}`, exitCode),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function repoRoot(dir: string): Promise<string> {
  return (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
}

export async function branchExists(
  repoPath: string,
  branch: string,
): Promise<boolean> {
  try {
    await git(repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCommit(
  repoPath: string,
  ref: string,
): Promise<string> {
  try {
    const sha = await git(repoPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${ref}^{commit}`,
    ]);
    return sha.trim();
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) {
      throw new Error(`Base ref ${ref} not found`);
    }
    throw error;
  }
}

export async function createWorktree(
  repoPath: string,
  baseCommit: string,
  branch: string,
  worktreePath: string,
): Promise<void> {
  const args = ['worktree', 'add', '-b', branch, worktreePath, baseCommit];
  for (let attempt = 0; ; attempt++) {
    try {
      await git(repoPath, args);
      return;
    } catch (error) {
      if (attempt >= LOCK_RETRY_DELAYS_MS.length || !isLockError(error)) {
        throw error;
      }
      await delay(LOCK_RETRY_DELAYS_MS[attempt]);
    }
  }
}

const LOCK_RETRY_DELAYS_MS = [200, 400, 800];

function isLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes('.lock')) {
    return false;
  }
  return (
    message.includes('index.lock') ||
    message.includes('cannot lock ref') ||
    message.includes('Unable to create')
  );
}

const REPO_PROFILE = '.factory.json';

export function inScope(file: string, scope: Task['scope']): boolean {
  const lower = file.normalize('NFKC').toUpperCase().toLowerCase();
  if (lower === REPO_PROFILE || lower.startsWith(`${REPO_PROFILE}/`)) {
    return false;
  }
  const included = scope.include.some(glob =>
    minimatch(file, glob, {dot: true}),
  );
  if (!included) {
    return false;
  }
  return !(scope.exclude ?? []).some(glob =>
    minimatch(file, glob, {dot: true}),
  );
}

const STATUS: Record<string, ChangeSet['files'][number]['status']> = {
  A: 'added',
  M: 'modified',
  T: 'modified',
  D: 'deleted',
};

export async function collectChangeSet(
  worktreePath: string,
  baseRef: string,
  scope: Task['scope'],
): Promise<ChangeSet> {
  await git(worktreePath, ['add', '-A']);
  const nameStatus = await git(worktreePath, [
    'diff',
    '--cached',
    '--no-renames',
    '--name-status',
    '-z',
    baseRef,
  ]);
  const diff = await git(worktreePath, [
    'diff',
    '--cached',
    '--no-renames',
    baseRef,
  ]);
  const fields = nameStatus.split('\0').filter(field => field !== '');
  const files: ChangeSet['files'] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i].charAt(0);
    const status = STATUS[code];
    if (!status) {
      throw new Error(
        `Unexpected git status ${fields[i]} for ${fields[i + 1]}`,
      );
    }
    files.push({path: fields[i + 1], status});
  }
  const outOfScope = files
    .map(file => file.path)
    .filter(file => !inScope(file, scope));
  return {files, diff, outOfScope};
}

export async function commitAll(
  worktreePath: string,
  message: string,
): Promise<string> {
  await git(worktreePath, ['add', '-A']);
  await git(worktreePath, ['commit', '--no-verify', '-m', message]);
  const sha = await git(worktreePath, ['rev-parse', 'HEAD']);
  return sha.trim();
}
