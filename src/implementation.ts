import type {Options} from '@anthropic-ai/claude-agent-sdk';

import {runStructuredAgent} from './agent.js';
import type {QueryFn} from './agent.js';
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
  IMPLEMENTATION_SYSTEM_PROMPT,
  implementationTestsPrompt,
  renderImplementationPrompt,
} from './prompts.js';
import type {SnapshotRecorder} from './static-check.js';
import {RUN_TESTS_TOOL, createTestRunner, testToolServer} from './test-tool.js';

const IMPLEMENTATION_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'];
const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'];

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
  },
): Promise<AgentCall<ImplementationRequest, ImplementationResponse>> {
  const options: Options = {
    cwd: ctx.worktreePath,
    model: ctx.model.model,
    effort: ctx.model.effort,
    tools: [...IMPLEMENTATION_TOOLS],
    allowedTools: [...ALLOWED_TOOLS],
    permissionMode: 'acceptEdits',
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    },
    settingSources: [],
    maxTurns: 150,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: IMPLEMENTATION_SYSTEM_PROMPT,
    },
  };
  if (ctx.tests) {
    const runner = createTestRunner({
      ...ctx.tests,
      worktreePath: ctx.worktreePath,
      scope: req.task.scope,
    });
    options.mcpServers = {factory_tests: testToolServer(runner)};
    options.allowedTools = [...ALLOWED_TOOLS, RUN_TESTS_TOOL];
    options.systemPrompt = {
      type: 'preset',
      preset: 'claude_code',
      append: `${IMPLEMENTATION_SYSTEM_PROMPT} ${implementationTestsPrompt(ctx.tests.spec)}`,
    };
  }
  if (ctx.sessionId !== undefined) options.resume = ctx.sessionId;
  if (ctx.maxBudgetUsd !== undefined) options.maxBudgetUsd = ctx.maxBudgetUsd;
  const run = await runStructuredAgent({
    prompt: renderImplementationPrompt(req, ctx.sessionId !== undefined),
    schema: ImplementationResponseSchema,
    options,
    queryFn: ctx.queryFn,
  });
  return {
    request: req,
    response: run.response,
    sessionId: run.sessionId,
    costUsd: run.costUsd,
  };
}
