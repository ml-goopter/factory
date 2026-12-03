import {readFile, realpath} from 'node:fs/promises';
import path from 'node:path';

import {
  RepoProfile,
  RepoProfileSchema,
  StaticCheck,
  Task,
} from './contracts.js';
import {repoRoot} from './git.js';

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

export async function loadRepoProfile(repoPath: string): Promise<RepoProfile> {
  const file = profilePath(repoPath);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`No repo profile: ${file} not found`);
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid repo profile ${file}: ${message}`);
  }
  const {profile, error} = parseRepoProfile(value);
  if (!profile) {
    throw new Error(`Invalid repo profile ${file}: ${error}`);
  }
  return profile;
}

export async function requireRepoRoot(repoPath: string): Promise<void> {
  const toplevel = await realpath(await repoRoot(repoPath));
  if ((await realpath(repoPath)) !== toplevel) {
    throw new Error(`repo.path must be the repository root (${toplevel})`);
  }
}

export function resolveChecks(task: Task, profile: RepoProfile): StaticCheck[] {
  return task.checks && task.checks.length > 0 ? task.checks : profile.checks;
}
