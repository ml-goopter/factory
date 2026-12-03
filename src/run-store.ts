import {randomBytes} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {
  RunStateSchema,
  type PipelineResponse,
  type RunState,
} from './contracts.js';

export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, {force: true});
    throw error;
  }
}

export async function saveState(
  runsDir: string,
  state: RunState,
): Promise<void> {
  await writeJsonAtomic(path.join(runsDir, state.runId, 'state.json'), state);
}

export async function loadState(
  runsDir: string,
  runId: string,
): Promise<RunState> {
  let text: string;
  try {
    text = await readFile(path.join(runsDir, runId, 'state.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Run ${runId} not found`);
    }
    throw error;
  }
  return RunStateSchema.parse(JSON.parse(text));
}

export async function saveResponse(
  runsDir: string,
  response: PipelineResponse,
): Promise<void> {
  await writeJsonAtomic(
    path.join(runsDir, response.runId, 'response.json'),
    response,
  );
}
