import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';

import {
  RepoProfile,
  RepoProfileSchema,
  StaticCheck,
  Task,
} from './contracts.js';

export async function loadRepoProfile(
  reposDir: string,
  repoPath: string,
): Promise<RepoProfile> {
  const target = path.resolve(repoPath);
  const names = (await readdir(reposDir))
    .filter(name => name.endsWith('.json'))
    .sort();
  const profiles: RepoProfile[] = [];
  for (const name of names) {
    const raw = await readFile(path.join(reposDir, name), 'utf8');
    profiles.push(RepoProfileSchema.parse(JSON.parse(raw)));
  }
  const match = profiles.find(profile => path.resolve(profile.repo) === target);
  if (!match) {
    throw new Error(`No repo profile for ${target}`);
  }
  return match;
}

export function resolveChecks(task: Task, profile: RepoProfile): StaticCheck[] {
  const checks =
    task.checks && task.checks.length > 0 ? task.checks : profile.checks;
  if (checks.length === 0) {
    throw new Error(`Repo ${profile.repo} has no static checks`);
  }
  return checks;
}
