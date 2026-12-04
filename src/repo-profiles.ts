import {readFile, realpath} from 'node:fs/promises';
import path from 'node:path';

import {
  RepoProfile,
  RepoProfileSchema,
  StaticCheck,
  Task,
} from './contracts.js';
import {git, repoRoot} from './git.js';

export const PROFILE_FILE = '.factory.json';

export function profilePath(repoPath: string): string {
  return path.join(repoPath, PROFILE_FILE);
}

export function parseRepoProfile(value: unknown): {
  profile?: RepoProfile;
  error?: string;
} {
  const result = RepoProfileSchema.safeParse(value);
  if (result.success) {
    return {profile: result.data};
  }
  const error = result.error.issues
    .map(issue => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  return {error};
}

export interface RepoProfileRead {
  path: string;
  exists: boolean;
  profile?: RepoProfile;
  error?: string;
}

export async function readRepoProfile(root: string): Promise<RepoProfileRead> {
  const file = profilePath(root);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {path: file, exists: false};
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      path: file,
      exists: true,
      error: `Invalid repo profile ${file}: ${message}`,
    };
  }
  const {profile, error} = parseRepoProfile(value);
  if (!profile) {
    return {
      path: file,
      exists: true,
      error: `Invalid repo profile ${file}: ${error}`,
    };
  }
  return {path: file, exists: true, profile};
}

export async function loadRepoProfile(root: string): Promise<RepoProfile> {
  const read = await readRepoProfile(root);
  if (!read.exists) {
    throw new Error(`No repo profile: ${read.path} not found`);
  }
  if (!read.profile) {
    throw new Error(read.error);
  }
  return read.profile;
}

async function realOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function mainCheckout(dir: string): Promise<string | undefined> {
  try {
    const common = (await git(dir, ['rev-parse', '--git-common-dir'])).trim();
    return await realpath(path.dirname(path.resolve(dir, common)));
  } catch {
    return undefined;
  }
}

export async function requireUsableRepoRoot(
  repoPath: string,
  factoryHome: string,
): Promise<string> {
  const real = await realpath(repoPath);
  const toplevel = await realpath(await repoRoot(repoPath));
  const work = await realOrResolved(path.join(factoryHome, 'work'));
  if (isWithin(toplevel, work) || isWithin(real, work)) {
    const main = await mainCheckout(toplevel);
    const hint = main === undefined ? '' : ` (${main})`;
    throw new Error(
      `repo.path is a factory worktree; use the main checkout${hint}`,
    );
  }
  if (real !== toplevel) {
    throw new Error(`repo.path must be the repository root (${toplevel})`);
  }
  return toplevel;
}

export function resolveChecks(task: Task, profile: RepoProfile): StaticCheck[] {
  return task.checks && task.checks.length > 0 ? task.checks : profile.checks;
}
