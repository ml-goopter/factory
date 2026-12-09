import type {CanUseTool, Options} from '@anthropic-ai/claude-agent-sdk';

import {runStructuredAgent} from './agent.js';
import type {QueryFn} from './agent.js';
import {ReviewAgentOutputSchema} from './contracts.js';
import type {
  AgentCall,
  AgentModel,
  ReviewAgentOutput,
  ReviewRequest,
} from './contracts.js';
import {REVIEW_SYSTEM_PROMPT, renderReviewPrompt} from './prompts.js';

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const ALWAYS_ALLOWED = [...READ_TOOLS, 'StructuredOutput'];
const REVIEW_TOOLS = [...READ_TOOLS, 'Bash'];
const GIT_READ_PREFIXES = ['git diff', 'git show', 'git log', 'git status'];
const GIT_SAFE_CHARS = /^[A-Za-z0-9 ._/:=@^~+,%-]+$/;
const DENIED = 'Review is read-only';

export const REVIEW_MAX_TURNS = 1000;

function writesOrExecutes(arg: string): boolean {
  return (
    arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff'
  );
}

function bashAllowed(command: string, exact: Set<string>): boolean {
  const trimmed = command.trim();
  if (exact.has(trimmed)) return true;
  if (!GIT_SAFE_CHARS.test(trimmed)) return false;
  if (trimmed.split(' ').some(writesOrExecutes)) return false;
  return GIT_READ_PREFIXES.some(
    prefix => trimmed === prefix || trimmed.startsWith(prefix + ' '),
  );
}

export function reviewPermission(
  req: ReviewRequest,
  staticCommands: string[],
): CanUseTool {
  const exact = new Set(
    [...req.testsRun.map(t => t.command), ...staticCommands].map(c => c.trim()),
  );
  return async (toolName, input) => {
    const allowed = ALWAYS_ALLOWED.includes(toolName)
      ? true
      : toolName === 'Bash' &&
        typeof input.command === 'string' &&
        bashAllowed(input.command, exact);
    if (allowed) return {behavior: 'allow', updatedInput: input};
    return {behavior: 'deny', message: DENIED};
  };
}

export async function runReview(
  req: ReviewRequest,
  ctx: {
    worktreePath: string;
    model: AgentModel;
    maxBudgetUsd?: number;
    staticCommands: string[];
    queryFn: QueryFn;
  },
): Promise<AgentCall<ReviewRequest, ReviewAgentOutput>> {
  const options: Options = {
    cwd: ctx.worktreePath,
    model: ctx.model.model,
    effort: ctx.model.effort,
    tools: REVIEW_TOOLS,
    allowedTools: READ_TOOLS,
    permissionMode: 'default',
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
    },
    canUseTool: reviewPermission(req, ctx.staticCommands),
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: REVIEW_MAX_TURNS,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: REVIEW_SYSTEM_PROMPT,
    },
  };
  if (ctx.maxBudgetUsd !== undefined) options.maxBudgetUsd = ctx.maxBudgetUsd;
  const run = await runStructuredAgent({
    prompt: renderReviewPrompt(req),
    schema: ReviewAgentOutputSchema,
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
