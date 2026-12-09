import type {Options} from '@anthropic-ai/claude-agent-sdk';

import {runStructuredAgent} from './agent.js';
import type {QueryFn} from './agent.js';
import type {CallerFiles} from './caller-files.js';
import {ImplementationResponseSchema} from './contracts.js';
import type {
  AgentCall,
  AgentModel,
  AgentTestRun,
  ImplementationRequest,
  ImplementationResponse,
  TestSpec,
} from './contracts.js';
import {
  implementationAppend,
  renderImplementationPrompt,
  workerPrompt,
} from './prompts.js';
import type {SnapshotRecorder} from './static-check.js';
import {RUN_TESTS_TOOL, createTestRunner, testToolServer} from './test-tool.js';

const IMPLEMENTATION_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'];
const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'];

export const WORKER_AGENT = 'factory-worker';

export const IMPLEMENTATION_MAX_TURNS = 1000;

export const RUN_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '3',
  CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
});

const WORKER_DESCRIPTION =
  'Implements one independent, well-defined part of the task in this ' +
  'worktree, or runs a broad read-only search, and reports the files it ' +
  'changed. It does not run the test suite.';

export async function runImplementation(
  req: ImplementationRequest,
  ctx: {
    worktreePath: string;
    sessionId?: string;
    model: AgentModel;
    maxBudgetUsd?: number;
    queryFn: QueryFn;
    tests?: {
      spec: TestSpec;
      baseRef: string;
      env: Record<string, string>;
      record: (run: AgentTestRun) => Promise<void>;
      snapshot?: SnapshotRecorder;
    };
    caller?: CallerFiles;
  },
): Promise<AgentCall<ImplementationRequest, ImplementationResponse>> {
  const plugin = ctx.caller?.plugin;
  const callerPrompt = ctx.caller?.systemPrompt;
  const options: Options = {
    cwd: ctx.worktreePath,
    model: ctx.model.model,
    effort: ctx.model.effort,
    tools: [...IMPLEMENTATION_TOOLS, 'Agent', ...(plugin ? ['Skill'] : [])],
    allowedTools: [
      ...ALLOWED_TOOLS,
      'Agent',
      ...(ctx.tests ? [RUN_TESTS_TOOL] : []),
    ],
    disallowedTools: ['Agent(fork)'],
    permissionMode: 'acceptEdits',
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    },
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: IMPLEMENTATION_MAX_TURNS,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: implementationAppend({tests: ctx.tests?.spec, callerPrompt}),
    },
    agents: {
      [WORKER_AGENT]: {
        description: WORKER_DESCRIPTION,
        prompt: workerPrompt({callerPrompt}),
        model: 'inherit',
        disallowedTools: ['Agent', RUN_TESTS_TOOL],
      },
    },
    env: {...process.env, ...RUN_ENV},
  };
  if (plugin) {
    options.plugins = [
      {type: 'local', path: plugin.path, skipMcpDiscovery: true},
    ];
    options.skills = [...plugin.skills];
  }
  if (ctx.tests) {
    const runner = createTestRunner({
      ...ctx.tests,
      worktreePath: ctx.worktreePath,
      scope: req.task.scope,
    });
    options.mcpServers = {factory_tests: testToolServer(runner)};
  }
  if (ctx.sessionId !== undefined) options.resume = ctx.sessionId;
  if (ctx.maxBudgetUsd !== undefined) options.maxBudgetUsd = ctx.maxBudgetUsd;
  const run = await runStructuredAgent({
    prompt: renderImplementationPrompt(req, ctx.sessionId !== undefined),
    schema: ImplementationResponseSchema,
    options,
    queryFn: ctx.queryFn,
  });
  const call: AgentCall<ImplementationRequest, ImplementationResponse> = {
    request: req,
    response: run.response,
    sessionId: run.sessionId,
    costUsd: run.costUsd,
  };
  if (run.subagents > 0) call.subagents = run.subagents;
  return call;
}
