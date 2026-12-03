#!/usr/bin/env node
import {realpathSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

import {query} from '@anthropic-ai/claude-agent-sdk';

import type {QueryFn} from './agent.js';
import {PipelineRequestSchema} from './contracts.js';
import type {PipelineResponse} from './contracts.js';
import {resumeRun, runPipeline} from './orchestrator.js';
import type {PipelineDeps} from './orchestrator.js';

const USAGE = 'Usage: factory run <requestFile> | factory resume <runId>';

export interface CliDeps {
  queryFn: QueryFn;
  factoryHome: string;
  stdout: (s: string) => void;
}

async function execute(
  command: 'run' | 'resume',
  arg: string,
  deps: PipelineDeps,
): Promise<PipelineResponse> {
  if (command === 'resume') return resumeRun(arg, deps);
  const request = PipelineRequestSchema.parse(
    JSON.parse(await readFile(arg, 'utf8')),
  );
  return runPipeline(request, deps);
}

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const [command, arg, ...rest] = argv;
  if (
    (command !== 'run' && command !== 'resume') ||
    arg === undefined ||
    rest.length > 0
  ) {
    deps.stdout(`${USAGE}\n`);
    return 2;
  }
  const pipelineDeps: PipelineDeps = {
    queryFn: deps.queryFn,
    factoryHome: deps.factoryHome,
  };
  try {
    const response = await execute(command, arg, pipelineDeps);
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
