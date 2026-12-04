import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);

export async function makeTempRepo(
  files: Record<string, string>,
): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-'));
  await run('git', ['init', '-b', 'main'], {cwd: dir});
  await run('git', ['config', 'user.name', 'Factory Test'], {cwd: dir});
  await run('git', ['config', 'user.email', 'factory@example.com'], {
    cwd: dir,
  });
  await run('git', ['config', 'commit.gpgsign', 'false'], {cwd: dir});
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), {recursive: true});
    await writeFile(target, content);
  }
  await run('git', ['add', '-A'], {cwd: dir});
  await run('git', ['commit', '-m', 'Initial commit'], {cwd: dir});
  return dir;
}

export async function addLinkedWorktree(
  repo: string,
  worktreePath: string,
  branch: string,
  files: Record<string, string> = {},
): Promise<string> {
  await mkdir(path.dirname(worktreePath), {recursive: true});
  await run('git', ['worktree', 'add', '-b', branch, worktreePath, 'main'], {
    cwd: repo,
  });
  for (const [file, content] of Object.entries(files)) {
    await writeFile(path.join(worktreePath, file), content);
  }
  return worktreePath;
}
