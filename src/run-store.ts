import {randomBytes} from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {
  PipelineRequestSchema,
  PipelineResponseSchema,
  RunStateSchema,
  type PipelineRequest,
  type PipelineResponse,
  type RunState,
} from './contracts.js';

const RUN_ID_PATTERN = /^\d{8}T\d{6}-[0-9a-f]{6}$/;

export function isRunId(id: string): boolean {
  return RUN_ID_PATTERN.test(id);
}

export function runDir(runsDir: string, runId: string): string {
  return path.join(runsDir, runId);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

export async function writeJsonAtomic(
  file: string,
  value: unknown,
): Promise<void> {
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
  await writeJsonAtomic(
    path.join(runDir(runsDir, state.runId), 'state.json'),
    state,
  );
}

async function readRunJson(
  runsDir: string,
  runId: string,
  name: string,
): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path.join(runDir(runsDir, runId), name), 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      throw new Error(`Run ${runId} not found`);
    }
    throw error;
  }
  return JSON.parse(text);
}

export async function loadState(
  runsDir: string,
  runId: string,
): Promise<RunState> {
  return RunStateSchema.parse(await readRunJson(runsDir, runId, 'state.json'));
}

export async function loadResponse(
  runsDir: string,
  runId: string,
): Promise<PipelineResponse> {
  return PipelineResponseSchema.parse(
    await readRunJson(runsDir, runId, 'response.json'),
  );
}

export async function saveResponse(
  runsDir: string,
  response: PipelineResponse,
): Promise<void> {
  await writeJsonAtomic(
    path.join(runDir(runsDir, response.runId), 'response.json'),
    response,
  );
}

async function readOptionalJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(text);
}

export async function saveRequest(
  runsDir: string,
  runId: string,
  request: PipelineRequest,
): Promise<void> {
  const file = path.join(runDir(runsDir, runId), 'request.json');
  const existing = await readOptionalJson(file);
  if (existing !== undefined) {
    const parsed = PipelineRequestSchema.safeParse(existing);
    const saved = parsed.success ? parsed.data : existing;
    if (
      isDeepStrictEqual(
        JSON.parse(JSON.stringify(saved)),
        JSON.parse(JSON.stringify(request)),
      )
    ) {
      return;
    }
    throw new Error(`Run ${runId} already has a different request`);
  }
  await writeJsonAtomic(file, request);
}

export async function loadRequest(
  runsDir: string,
  runId: string,
): Promise<PipelineRequest | undefined> {
  const value = await readOptionalJson(
    path.join(runDir(runsDir, runId), 'request.json'),
  );
  return value === undefined ? undefined : PipelineRequestSchema.parse(value);
}

const HISTORY_FILE = /^response-(\d+)\.json$/;

export async function archiveResponse(
  runsDir: string,
  runId: string,
): Promise<string | undefined> {
  const dir = runDir(runsDir, runId);
  const source = path.join(dir, 'response.json');
  try {
    await stat(source);
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  const history = path.join(dir, 'history');
  await mkdir(history, {recursive: true});
  let highest = 0;
  for (const name of await readdir(history)) {
    const match = HISTORY_FILE.exec(name);
    if (match) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  const target = path.join(history, `response-${highest + 1}.json`);
  await rename(source, target);
  return target;
}
