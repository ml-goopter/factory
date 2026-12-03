import {execFile} from 'node:child_process';
import {minimatch} from 'minimatch';

import type {ChangeSet, Task} from './contracts.js';

const MAX_BUFFER = 256 * 1024 * 1024;

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {cwd, maxBuffer: MAX_BUFFER},
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new Error(`git ${args.join(' ')} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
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
  } catch {
    throw new Error(`Base ref ${ref} not found`);
  }
}

export async function createWorktree(
  repoPath: string,
  baseCommit: string,
  branch: string,
  worktreePath: string,
): Promise<void> {
  await git(repoPath, [
    'worktree',
    'add',
    '-b',
    branch,
    worktreePath,
    baseCommit,
  ]);
}

export function inScope(file: string, scope: Task['scope']): boolean {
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
  await git(worktreePath, [
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--no-verify',
    '-m',
    message,
  ]);
  const sha = await git(worktreePath, ['rev-parse', 'HEAD']);
  return sha.trim();
}
