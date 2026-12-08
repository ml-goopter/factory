#!/usr/bin/env node
import {realpathSync, rmdirSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

import {query} from '@anthropic-ai/claude-agent-sdk';

import type {QueryFn} from './agent.js';
import type {HttpServeIo, HttpServeOptions} from './mcp-http.js';
import {answerBlockedRun} from './answer.js';
import {validateCallerFiles} from './caller-files.js';
import {DEFAULT_SIGKILL_AFTER_MS, escalateCancel} from './cancel-escalation.js';
import {AnswerBySchema, PipelineRequestSchema} from './contracts.js';
import type {AnswerBy, PipelineRequest, PipelineResponse} from './contracts.js';
import {resolveFactoryHome} from './factory-home.js';
import {checkHealth, formatCheck} from './health.js';
import type {HealthReport} from './health.js';
import type {InstallEnv, InstallTarget} from './install.js';
import {resumeRun, runPipeline} from './orchestrator.js';
import type {PipelineDeps} from './orchestrator.js';
import {acquireRunLock, releaseRunLockSync} from './run-lock.js';
import {readRunStatus} from './run-status.js';
import {
  archiveResponse,
  isRunId,
  loadState,
  newRunId,
  runDir,
  saveRequest,
} from './run-store.js';
import {killAllShellChildren} from './shell.js';

const USAGE =
  'Usage: factory run <requestFile> [--run-id <runId>] | factory resume <runId> [--answer <text> [--answered-by user|session]] | factory wait <runId> [--interval <ms>] | factory serve-mcp [--http [--host <host>] [--port <port>] [--token-file <path>] [--allow-remote]] | factory doctor | factory install --claude-code [--scope user|project] [--dry-run] | factory install --mcp-json | factory install --paperclip';
const DEFAULT_WAIT_INTERVAL_MS = 5000;

export interface CliDeps {
  queryFn: QueryFn;
  factoryHome: string;
  stdout: (s: string) => void;
  serveMcp?: (factoryHome: string) => Promise<void>;
  serveMcpHttp?: (
    factoryHome: string,
    options: HttpServeOptions,
    io: HttpServeIo,
  ) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  checkHealth?: () => Promise<HealthReport>;
  /** Where messages that are not the command's result go; stdout if unset. */
  stderr?: (s: string) => void;
  /** Overrides for `factory install` (paths, exec and fs). */
  install?: Partial<InstallEnv>;
}

type Command =
  | {kind: 'run'; requestFile: string; runId?: string}
  | {kind: 'resume'; runId: string; answer?: string; answeredBy?: AnswerBy}
  | {kind: 'wait'; runId: string; intervalMs: number}
  | {kind: 'serve-mcp'}
  | {kind: 'doctor'}
  | {kind: 'install'; target: InstallTarget}
  | {kind: 'serve-mcp-http'; options: HttpServeOptions};

const DEFAULT_HTTP_HOST = '127.0.0.1';
const DEFAULT_HTTP_PORT = 7341;

function parseArgs(argv: string[]): Command | undefined {
  const [command, ...args] = argv;
  if (command === 'run') {
    if (args.length === 1) return {kind: 'run', requestFile: args[0]};
    if (args.length === 3 && args[1] === '--run-id') {
      return {kind: 'run', requestFile: args[0], runId: args[2]};
    }
    return undefined;
  }
  if (command === 'resume') {
    return parseResume(args);
  }
  if (command === 'wait') {
    return parseWait(args);
  }
  if (command === 'serve-mcp') {
    return parseServeMcp(args);
  }
  if (command === 'doctor' && args.length === 0) return {kind: 'doctor'};
  if (command === 'install') {
    const target = parseInstall(args);
    return target === undefined ? undefined : {kind: 'install', target};
  }
  return undefined;
}

function parseInstall(args: string[]): InstallTarget | undefined {
  if (args.length === 1 && args[0] === '--mcp-json') return {kind: 'mcp-json'};
  if (args.length === 1 && args[0] === '--paperclip') {
    return {kind: 'paperclip'};
  }
  if (args[0] !== '--claude-code') return undefined;
  let scope: 'user' | 'project' | undefined;
  let dryRun = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--dry-run' && !dryRun) {
      dryRun = true;
    } else if (args[i] === '--scope' && scope === undefined) {
      const value = args[++i];
      if (value !== 'user' && value !== 'project') return undefined;
      scope = value;
    } else {
      return undefined;
    }
  }
  return {kind: 'claude-code', scope: scope ?? 'user', dryRun};
}

function parseServeMcp(args: string[]): Command | undefined {
  if (args.length === 0) return {kind: 'serve-mcp'};
  const options: HttpServeOptions = {
    host: DEFAULT_HTTP_HOST,
    port: DEFAULT_HTTP_PORT,
    allowRemote: false,
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === '--http') continue;
    if (flag === '--allow-remote') {
      options.allowRemote = true;
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      return undefined;
    }
    i++;
    if (flag === '--host') {
      options.host = value;
    } else if (flag === '--token-file') {
      options.tokenFile = value;
    } else if (flag === '--port' && /^\d+$/.test(value)) {
      const port = Number(value);
      if (port < 1 || port > 65535) return undefined;
      options.port = port;
    } else {
      return undefined;
    }
  }
  return seen.has('--http') ? {kind: 'serve-mcp-http', options} : undefined;
}

function parseResume(args: string[]): Command | undefined {
  if (args.length === 1) return {kind: 'resume', runId: args[0]};
  if (args.length < 3 || args[1] !== '--answer') return undefined;
  const command = {kind: 'resume' as const, runId: args[0], answer: args[2]};
  if (args.length === 3) return command;
  if (args.length !== 5 || args[3] !== '--answered-by') return undefined;
  const by = AnswerBySchema.safeParse(args[4]);
  return by.success ? {...command, answeredBy: by.data} : undefined;
}

function parseWait(args: string[]): Command | undefined {
  if (args.length === 1) {
    return {kind: 'wait', runId: args[0], intervalMs: DEFAULT_WAIT_INTERVAL_MS};
  }
  if (args.length === 3 && args[1] === '--interval' && /^\d+$/.test(args[2])) {
    const intervalMs = Number(args[2]);
    if (Number.isSafeInteger(intervalMs) && intervalMs > 0) {
      return {kind: 'wait', runId: args[0], intervalMs};
    }
  }
  return undefined;
}

function requireAbsoluteRepo(request: PipelineRequest): void {
  if (!path.isAbsolute(request.repo.path)) {
    throw new Error('repo.path must be absolute');
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function installSignalHandlers(runsDir: string, runId: string): () => void {
  const onSignal = () => {
    void killAllShellChildren().finally(() => {
      releaseRunLockSync(runsDir, runId);
      process.exit(130);
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  return () => {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  };
}

async function refuseExisting(runsDir: string, runId: string): Promise<void> {
  const dir = runDir(runsDir, runId);
  if (
    (await fileExists(path.join(dir, 'state.json'))) ||
    (await fileExists(path.join(dir, 'response.json')))
  ) {
    throw new Error(`Run ${runId} already exists`);
  }
}

async function startRun(
  requestFile: string,
  chosenRunId: string | undefined,
  runsDir: string,
  deps: PipelineDeps,
): Promise<PipelineResponse> {
  const request = PipelineRequestSchema.parse(
    JSON.parse(await readFile(requestFile, 'utf8')),
  );
  requireAbsoluteRepo(request);
  const runId = chosenRunId ?? newRunId(deps.now?.());
  if (!isRunId(runId)) {
    throw new Error(`Invalid run ID ${runId}`);
  }
  await validateCallerFiles(request);
  await refuseExisting(runsDir, runId);
  await acquireRunLock(runsDir, runId);
  let removeHandlers = () => {};
  try {
    await refuseExisting(runsDir, runId);
    await saveRequest(runsDir, runId, request);
    removeHandlers = installSignalHandlers(runsDir, runId);
    return await runPipeline(request, deps, {runId});
  } finally {
    removeHandlers();
    releaseRunLockSync(runsDir, runId);
  }
}

function removeIfEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    return;
  }
}

async function resume(
  runId: string,
  runsDir: string,
  deps: PipelineDeps,
  answer?: string,
  answeredBy?: AnswerBy,
): Promise<PipelineResponse> {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
  await acquireRunLock(runsDir, runId);
  let removeHandlers = () => {};
  try {
    let state = await loadState(runsDir, runId);
    requireAbsoluteRepo(state.request);
    if (answer !== undefined) {
      state = await answerBlockedRun(
        runsDir,
        runId,
        answer,
        new Date(),
        answeredBy,
      );
    }
    if (state.step !== 'done') {
      await archiveResponse(runsDir, runId);
    }
    removeHandlers = installSignalHandlers(runsDir, runId);
    return await resumeRun(runId, deps);
  } finally {
    removeHandlers();
    releaseRunLockSync(runsDir, runId);
    removeIfEmpty(runDir(runsDir, runId));
  }
}

async function waitForRun(
  runId: string,
  intervalMs: number,
  runsDir: string,
  deps: CliDeps,
): Promise<number> {
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  for (;;) {
    const status = await readRunStatus(runsDir, runId);
    if (status.status !== 'running') {
      deps.stdout(`${JSON.stringify(status, null, 2)}\n`);
      return 0;
    }
    await escalateCancel(runsDir, runId, {
      now: new Date(),
      sigkillAfterMs: DEFAULT_SIGKILL_AFTER_MS,
    });
    await sleep(intervalMs);
  }
}

async function runInstall(
  target: InstallTarget,
  deps: CliDeps,
): Promise<number> {
  const {install, defaultInstallEnv} = await import('./install.js');
  const env = {
    ...defaultInstallEnv({
      stdout: deps.stdout,
      stderr: deps.stderr ?? deps.stdout,
    }),
    ...deps.install,
  };
  try {
    return await install(target, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    env.stderr(`Error: ${message}\n`);
    return 1;
  }
}

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const command = parseArgs(argv);
  if (command === undefined) {
    deps.stdout(`${USAGE}\n`);
    return 2;
  }
  if (command.kind === 'serve-mcp') {
    const serve = deps.serveMcp ?? (await import('./mcp-server.js')).serveMcp;
    await serve(deps.factoryHome);
    return 0;
  }
  if (command.kind === 'doctor') {
    const report = await (
      deps.checkHealth ?? (() => checkHealth(process.env, deps.factoryHome))
    )();
    for (const check of report.checks) deps.stdout(`${formatCheck(check)}\n`);
    return report.ok ? 0 : 1;
  }
  if (command.kind === 'install') {
    return runInstall(command.target, deps);
  }
  if (command.kind === 'serve-mcp-http') {
    const serve =
      deps.serveMcpHttp ?? (await import('./mcp-http.js')).serveMcpHttp;
    try {
      await serve(deps.factoryHome, command.options, {log: deps.stdout});
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.stdout(`Error: ${message}\n`);
      return 1;
    }
  }
  const pipelineDeps: PipelineDeps = {
    queryFn: deps.queryFn,
    factoryHome: deps.factoryHome,
  };
  const runsDir = path.resolve(deps.factoryHome, 'runs');
  try {
    if (command.kind === 'wait') {
      return await waitForRun(command.runId, command.intervalMs, runsDir, deps);
    }
    const response =
      command.kind === 'run'
        ? await startRun(
            command.requestFile,
            command.runId,
            runsDir,
            pipelineDeps,
          )
        : await resume(
            command.runId,
            runsDir,
            pipelineDeps,
            command.answer,
            command.answeredBy,
          );
    deps.stdout(`${JSON.stringify(response, null, 2)}\n`);
    return response.outcome === 'approved' ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.stdout(`Error: ${message}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2), {
    queryFn: query,
    factoryHome: resolveFactoryHome(process.env).path,
    stdout: s => process.stdout.write(s),
    stderr: s => process.stderr.write(s),
  });
}
