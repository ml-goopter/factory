import {spawn} from 'node:child_process';
import {closeSync, openSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';

import {
  DEFAULT_SIGKILL_AFTER_MS,
  escalateCancel,
  readLiveProcess,
  signalGroup,
} from './cancel-escalation.js';
import {answerBlockedRun, validateAnswer} from './answer.js';
import {validateCallerFiles} from './caller-files.js';
import {
  AnswerBySchema,
  PipelineRequestSchema,
  RepoProfileSchema,
} from './contracts.js';
import {resolveFactoryHome} from './factory-home.js';
import {checkHealth} from './health.js';
import type {HealthReport} from './health.js';
import {
  profilePath,
  readRepoProfile,
  requireUsableRepoRoot,
} from './repo-profiles.js';
import {acquireRunLock, recordSpawned, releaseRunLockSync} from './run-lock.js';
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
import {registerSkillPrompts} from './skill-prompts.js';

export type Spawner = (args: string[], logFile: string) => number;

export interface McpDeps {
  factoryHome: string;
  maxRuns: number;
  spawn: Spawner;
  sigkillAfterMs?: number;
  now?: () => Date;
  cliPath?: string;
  checkHealth?: () => Promise<HealthReport>;
  serialize?: Serializer;
}

export type Serializer = <T>(work: () => Promise<T>) => Promise<T>;

export function createSerializer(): Serializer {
  let gate: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = gate.then(work);
    gate = result.catch(() => undefined);
    return result;
  };
}

const DEFAULT_MAX_RUNS = 20;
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

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function waitCommand(
  factoryHome: string,
  cliPath: string,
  runId: string,
): string {
  return `FACTORY_HOME=${shellQuote(factoryHome)} ${shellQuote(process.execPath)} ${shellQuote(cliPath)} wait ${runId}`;
}

function jsonResult(value: unknown): CallToolResult {
  return {content: [{type: 'text', text: JSON.stringify(value, null, 2)}]};
}

function requireRunId(runId: string): void {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
}

async function requireRepoPath(
  repoPath: string,
  factoryHome: string,
): Promise<string> {
  if (!path.isAbsolute(repoPath)) {
    throw new Error('repoPath must be absolute');
  }
  return requireUsableRepoRoot(repoPath, factoryHome);
}

export function createFactoryServer(deps: McpDeps): McpServer {
  const runsDir = path.resolve(deps.factoryHome, 'runs');
  const sigkillAfterMs = deps.sigkillAfterMs ?? DEFAULT_SIGKILL_AFTER_MS;
  const now = () => deps.now?.() ?? new Date();
  const server = new McpServer({name: 'factory', version: '1.0.0'});

  const escalate = (runId: string): Promise<number | undefined> =>
    escalateCancel(runsDir, runId, {now: now(), sigkillAfterMs});

  const withWaitCommand = <T extends {runId: string}>(value: T) =>
    deps.cliPath === undefined
      ? value
      : {
          ...value,
          waitCommand: waitCommand(deps.factoryHome, deps.cliPath, value.runId),
        };

  const oneAtATime = deps.serialize ?? createSerializer();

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
      await validateCallerFiles(valid);
      const runId = await oneAtATime(async () => {
        await requireCapacity();
        const id = newRunId(now());
        await saveRequest(runsDir, id, valid);
        const requestFile = path.join(runDir(runsDir, id), 'request.json');
        await spawnLogged(id, ['run', requestFile, '--run-id', id]);
        return id;
      });
      return jsonResult(
        withWaitCommand({
          runId,
          branch: `factory/${valid.task.id}`,
          worktreePath: path.resolve(deps.factoryHome, 'work', runId),
        }),
      );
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
      await escalate(runId);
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
      const at = await escalate(runId);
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
        'Resume a stopped, cancelled or unfinished run from its saved state in a detached process. With answer, reopen a run that ended blocked and continue it with that answer; the answer reaches both agents. answeredBy (user or session) records who wrote the answer.',
      inputSchema: {
        runId: z.string(),
        answer: z.string().optional(),
        answeredBy: AnswerBySchema.optional(),
      },
    },
    async ({runId, answer, answeredBy}) => {
      requireRunId(runId);
      if (answeredBy !== undefined && answer === undefined) {
        throw new Error('answeredBy needs an answer');
      }
      await oneAtATime(async () => {
        const status = await readRunStatus(runsDir, runId);
        if (status.status === 'running') {
          throw new Error(`Run ${runId} is already running`);
        }
        if (answer !== undefined) {
          validateAnswer(answer);
          await requireCapacity();
          await acquireRunLock(runsDir, runId);
          try {
            await answerBlockedRun(runsDir, runId, answer, now(), answeredBy);
          } finally {
            releaseRunLockSync(runsDir, runId);
          }
          await spawnLogged(runId, ['resume', runId]);
          return;
        }
        if (!status.resumable || status.step === 'done') {
          throw new Error(`Run ${runId} cannot be resumed (${status.status})`);
        }
        await requireCapacity();
        await archiveResponse(runsDir, runId);
        await spawnLogged(runId, ['resume', runId]);
      });
      return jsonResult(withWaitCommand({runId}));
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

  server.registerTool(
    'get_repo_profile',
    {
      description:
        'Read the repo profile from <repo>/.factory.json. repoPath must be the absolute path of the repository root, not a factory worktree. Returns {path, exists: false} when the file is missing, {path, exists: true, profile} when it is valid, and {path, exists: true, error} when it is not valid JSON or fails the profile schema.',
      inputSchema: {repoPath: z.string()},
    },
    async ({repoPath}) => {
      const root = await requireRepoPath(repoPath, deps.factoryHome);
      return jsonResult(await readRepoProfile(root));
    },
  );

  server.registerTool(
    'save_repo_profile',
    {
      description:
        'Validate a repo profile and write it as .factory.json at the repository root, overwriting any existing file. repoPath must be the absolute path of the repository root, not a factory worktree. Returns {path}. It never commits or runs git commands that change state; the file is left uncommitted.',
      inputSchema: {repoPath: z.string(), profile: RepoProfileSchema},
    },
    async ({repoPath, profile}) => {
      const root = await requireRepoPath(repoPath, deps.factoryHome);
      const file = profilePath(root);
      await writeJsonAtomic(file, profile);
      return jsonResult({path: file});
    },
  );

  server.registerTool(
    'factory_health',
    {
      description:
        'Check the factory setup: Node version, an up-to-date build, a writable FACTORY_HOME, a Claude login for the Agent SDK, git with a global user.name and user.email, and claude on PATH (a warning only). Returns {ok, checks: [{name, ok, level, detail, fix?}]}; ok is false when any error-level check fails.',
      inputSchema: {},
    },
    async () =>
      jsonResult(
        await (
          deps.checkHealth ?? (() => checkHealth(process.env, deps.factoryHome))
        )(),
      ),
  );

  registerSkillPrompts(server);

  return server;
}

function maxRunsFromEnv(): number {
  const raw = process.env.FACTORY_MAX_RUNS;
  const value = Number(raw);
  return raw !== undefined && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_RUNS;
}

/** The environment for run processes: never the HTTP bearer token. */
export function runEnv(
  env: NodeJS.ProcessEnv,
  factoryHome: string,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {...env, FACTORY_HOME: factoryHome};
  delete result.FACTORY_MCP_TOKEN;
  return result;
}

export function defaultMcpDeps(factoryHome: string): McpDeps {
  const home = path.resolve(factoryHome);
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  return {
    factoryHome: home,
    maxRuns: maxRunsFromEnv(),
    spawn: defaultSpawner(cliPath, runEnv(process.env, home)),
    cliPath,
  };
}

export async function serveMcp(
  factoryHome: string = resolveFactoryHome(process.env).path,
): Promise<void> {
  const server = createFactoryServer(defaultMcpDeps(factoryHome));
  const closed = new Promise<void>(resolve => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
  await server.connect(new StdioServerTransport());
  await closed;
}
