import {spawn} from 'node:child_process';
import {closeSync, openSync} from 'node:fs';
import {mkdir, readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';

import {PipelineRequestSchema} from './contracts.js';
import {readLiveLock, readLiveSpawned, recordSpawned} from './run-lock.js';
import {countLiveRuns, listRuns, readRunStatus} from './run-status.js';
import {
  archiveResponse,
  isRunId,
  loadResponse,
  newRunId,
  runDir,
  saveRequest,
  writeJsonAtomic,
} from './run-store.js';

export type Spawner = (args: string[], logFile: string) => number;

export interface McpDeps {
  factoryHome: string;
  maxRuns: number;
  spawn: Spawner;
  sigkillAfterMs?: number;
  now?: () => Date;
}

const DEFAULT_MAX_RUNS = 20;
const DEFAULT_SIGKILL_AFTER_MS = 10_000;
const DEFAULT_LIST_LIMIT = 20;

export function defaultSpawner(
  cliPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Spawner {
  return (args, logFile) => {
    const fd = openSync(logFile, 'a');
    try {
      const child = spawn(process.execPath, [cliPath, ...args], {
        detached: true,
        stdio: ['ignore', fd, fd],
        env,
      });
      child.on('error', () => {});
      child.unref();
      if (child.pid === undefined) {
        throw new Error(`Cannot start ${cliPath}`);
      }
      return child.pid;
    } finally {
      closeSync(fd);
    }
  };
}

function jsonResult(value: unknown): CallToolResult {
  return {content: [{type: 'text', text: JSON.stringify(value, null, 2)}]};
}

function requireRunId(runId: string): void {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
}

async function mtimeMs(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function sendSignal(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
    return false;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (!sendSignal(-pid, signal)) {
    sendSignal(pid, signal);
  }
}

interface LiveProcess {
  pid: number;
  startedFile: string;
}

async function readLiveProcess(
  runsDir: string,
  runId: string,
): Promise<LiveProcess | undefined> {
  const lock = await readLiveLock(runsDir, runId);
  const spawned = await readLiveSpawned(runsDir, runId);
  if (spawned && (!lock || lock.pid === spawned.pid)) {
    return {pid: spawned.pid, startedFile: 'spawned.json'};
  }
  return lock ? {pid: lock.pid, startedFile: 'pid'} : undefined;
}

async function cancelledAt(
  runsDir: string,
  runId: string,
  live: LiveProcess,
): Promise<number | undefined> {
  const dir = runDir(runsDir, runId);
  const cancelTime = await mtimeMs(path.join(dir, 'cancelled.json'));
  const startTime = await mtimeMs(path.join(dir, live.startedFile));
  if (cancelTime === undefined || startTime === undefined) {
    return undefined;
  }
  if (cancelTime < startTime) {
    return undefined;
  }
  try {
    const parsed = z
      .object({at: z.string()})
      .safeParse(
        JSON.parse(await readFile(path.join(dir, 'cancelled.json'), 'utf8')),
      );
    const at = parsed.success ? Date.parse(parsed.data.at) : NaN;
    return Number.isNaN(at) ? cancelTime : at;
  } catch {
    return cancelTime;
  }
}

export function createFactoryServer(deps: McpDeps): McpServer {
  const runsDir = path.resolve(deps.factoryHome, 'runs');
  const sigkillAfterMs = deps.sigkillAfterMs ?? DEFAULT_SIGKILL_AFTER_MS;
  const now = () => deps.now?.() ?? new Date();
  const server = new McpServer({name: 'factory', version: '1.0.0'});

  const escalate = async (
    runId: string,
    live: LiveProcess,
  ): Promise<number | undefined> => {
    const at = await cancelledAt(runsDir, runId, live);
    if (at !== undefined && now().getTime() - at >= sigkillAfterMs) {
      signalGroup(live.pid, 'SIGKILL');
    }
    return at;
  };

  let gate: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const result = gate.then(work);
    gate = result.catch(() => undefined);
    return result;
  };

  const requireCapacity = async (): Promise<void> => {
    const running = await countLiveRuns(runsDir);
    if (running >= deps.maxRuns) {
      throw new Error(
        `Too many runs (${running} running, cap ${deps.maxRuns})`,
      );
    }
  };

  const spawnLogged = async (runId: string, args: string[]) => {
    const dir = runDir(runsDir, runId);
    await mkdir(dir, {recursive: true});
    const pid = deps.spawn(args, path.join(dir, 'log.txt'));
    await recordSpawned(runsDir, runId, pid, now());
  };

  server.registerTool(
    'start_pipeline',
    {
      description:
        'Start a detached factory run for a PipelineRequest. Returns the run ID, branch and worktree path at once; read progress with pipeline_status and the outcome with pipeline_result.',
      inputSchema: {request: PipelineRequestSchema},
    },
    async ({request: valid}) => {
      if (!path.isAbsolute(valid.repo.path)) {
        throw new Error('repo.path must be absolute');
      }
      const runId = await oneAtATime(async () => {
        await requireCapacity();
        const id = newRunId(now());
        await saveRequest(runsDir, id, valid);
        const requestFile = path.join(runDir(runsDir, id), 'request.json');
        await spawnLogged(id, ['run', requestFile, '--run-id', id]);
        return id;
      });
      return jsonResult({
        runId,
        branch: `factory/${valid.task.id}`,
        worktreePath: path.resolve(deps.factoryHome, 'work', runId),
      });
    },
  );

  server.registerTool(
    'pipeline_status',
    {
      description:
        'Report the status of a run from its run files and process checks.',
      inputSchema: {runId: z.string()},
    },
    async ({runId}) => {
      requireRunId(runId);
      const live = await readLiveProcess(runsDir, runId);
      if (live) {
        await escalate(runId, live);
      }
      return jsonResult(await readRunStatus(runsDir, runId));
    },
  );

  server.registerTool(
    'pipeline_result',
    {
      description: 'Return the PipelineResponse of a finished run.',
      inputSchema: {runId: z.string()},
    },
    async ({runId}) => {
      requireRunId(runId);
      const status = await readRunStatus(runsDir, runId);
      if (status.status !== 'finished') {
        throw new Error(`Run ${runId} has not finished`);
      }
      return jsonResult(await loadResponse(runsDir, runId));
    },
  );

  server.registerTool(
    'cancel_pipeline',
    {
      description:
        'Stop a running run with SIGTERM to its process group; SIGKILL follows if it is still running later.',
      inputSchema: {runId: z.string()},
    },
    async ({runId}) => {
      requireRunId(runId);
      const live = await readLiveProcess(runsDir, runId);
      if (!live) {
        throw new Error(`Run ${runId} is not running`);
      }
      const at = await escalate(runId, live);
      if (at === undefined) {
        await writeJsonAtomic(
          path.join(runDir(runsDir, runId), 'cancelled.json'),
          {at: now().toISOString()},
        );
      }
      signalGroup(live.pid, 'SIGTERM');
      return jsonResult({runId, cancelled: true});
    },
  );

  server.registerTool(
    'resume_pipeline',
    {
      description:
        'Resume a stopped, cancelled or unfinished run from its saved state in a detached process.',
      inputSchema: {runId: z.string()},
    },
    async ({runId}) => {
      requireRunId(runId);
      await oneAtATime(async () => {
        const status = await readRunStatus(runsDir, runId);
        if (status.status === 'running') {
          throw new Error(`Run ${runId} is already running`);
        }
        if (!status.resumable || status.step === 'done') {
          throw new Error(`Run ${runId} cannot be resumed (${status.status})`);
        }
        await requireCapacity();
        await archiveResponse(runsDir, runId);
        await spawnLogged(runId, ['resume', runId]);
      });
      return jsonResult({runId});
    },
  );

  server.registerTool(
    'list_runs',
    {
      description: 'List the most recent runs, newest first.',
      inputSchema: {limit: z.number().int().min(1).max(100).optional()},
    },
    async ({limit}) =>
      jsonResult(await listRuns(runsDir, limit ?? DEFAULT_LIST_LIMIT)),
  );

  return server;
}

function maxRunsFromEnv(): number {
  const raw = process.env.FACTORY_MAX_RUNS;
  const value = Number(raw);
  return raw !== undefined && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_RUNS;
}

export async function serveMcp(factoryHome: string): Promise<void> {
  const home = path.resolve(factoryHome);
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const server = createFactoryServer({
    factoryHome: home,
    maxRuns: maxRunsFromEnv(),
    spawn: defaultSpawner(cliPath, {...process.env, FACTORY_HOME: home}),
  });
  const closed = new Promise<void>(resolve => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
  await server.connect(new StdioServerTransport());
  await closed;
}
