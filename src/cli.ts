#!/usr/bin/env node
import {realpathSync, rmdirSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {query} from '@anthropic-ai/claude-agent-sdk';

import type {QueryFn} from './agent.js';
import {PipelineRequestSchema} from './contracts.js';
import type {PipelineRequest, PipelineResponse} from './contracts.js';
import {resumeRun, runPipeline} from './orchestrator.js';
import type {PipelineDeps} from './orchestrator.js';
import {acquireRunLock, releaseRunLockSync} from './run-lock.js';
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
  'Usage: factory run <requestFile> [--run-id <runId>] | factory resume <runId> | factory serve-mcp';

export interface CliDeps {
  queryFn: QueryFn;
  factoryHome: string;
  stdout: (s: string) => void;
  serveMcp?: (factoryHome: string) => Promise<void>;
}

type Command =
  | {kind: 'run'; requestFile: string; runId?: string}
  | {kind: 'resume'; runId: string}
  | {kind: 'serve-mcp'};

function parseArgs(argv: string[]): Command | undefined {
  const [command, ...args] = argv;
  if (command === 'run') {
    if (args.length === 1) return {kind: 'run', requestFile: args[0]};
    if (args.length === 3 && args[1] === '--run-id') {
      return {kind: 'run', requestFile: args[0], runId: args[2]};
    }
    return undefined;
  }
  if (command === 'resume' && args.length === 1) {
    return {kind: 'resume', runId: args[0]};
  }
  if (command === 'serve-mcp' && args.length === 0) return {kind: 'serve-mcp'};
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
    killAllShellChildren();
    releaseRunLockSync(runsDir, runId);
    process.exit(130);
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
): Promise<PipelineResponse> {
  if (!isRunId(runId)) {
    throw new Error(`Run ${runId} not found`);
  }
  await acquireRunLock(runsDir, runId);
  let removeHandlers = () => {};
  try {
    const state = await loadState(runsDir, runId);
    requireAbsoluteRepo(state.request);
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
  const pipelineDeps: PipelineDeps = {
    queryFn: deps.queryFn,
    factoryHome: deps.factoryHome,
  };
  const runsDir = path.resolve(deps.factoryHome, 'runs');
  try {
    const response =
      command.kind === 'run'
        ? await startRun(
            command.requestFile,
            command.runId,
            runsDir,
            pipelineDeps,
          )
        : await resume(command.runId, runsDir, pipelineDeps);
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
    factoryHome: process.env.FACTORY_HOME ?? process.cwd(),
    stdout: s => process.stdout.write(s),
  });
}
