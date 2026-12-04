import type {Options, SDKMessage} from '@anthropic-ai/claude-agent-sdk';
import {z} from 'zod';

export type QueryFn = (params: {
  prompt: string;
  options?: Options;
}) => AsyncIterable<SDKMessage>;

export interface AgentRun<T> {
  response: T;
  sessionId: string;
  costUsd: number;
  subagents: number;
}

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

function subagentStarts(message: SDKMessage): number {
  if (message.type !== 'assistant' || message.parent_tool_use_id !== null) {
    return 0;
  }
  return message.message.content.filter(
    block => block.type === 'tool_use' && SUBAGENT_TOOLS.has(block.name),
  ).length;
}

export class AgentRunError extends Error {
  override readonly name = 'AgentRunError';

  constructor(
    message: string,
    readonly subtype: string,
    readonly sessionId: string,
    readonly costUsd: number,
  ) {
    super(message);
  }
}

export async function runStructuredAgent<T>(params: {
  prompt: string;
  schema: z.ZodType<T>;
  options: Options;
  queryFn: QueryFn;
}): Promise<AgentRun<T>> {
  const options: Options = {
    ...params.options,
    outputFormat: {
      type: 'json_schema',
      schema: z.toJSONSchema(params.schema, {target: 'draft-7'}),
    },
  };
  let sessionId = '';
  let subagents = 0;
  for await (const message of params.queryFn({
    prompt: params.prompt,
    options,
  })) {
    if ('session_id' in message && typeof message.session_id === 'string') {
      sessionId = message.session_id;
    }
    subagents += subagentStarts(message);
    if (message.type !== 'result') continue;
    const costUsd = message.total_cost_usd;
    if (message.subtype !== 'success') {
      throw new AgentRunError(
        message.errors.length > 0
          ? message.errors.join('\n')
          : `Agent run failed: ${message.subtype}`,
        message.subtype,
        message.session_id,
        costUsd,
      );
    }
    if (message.is_error) {
      throw new AgentRunError(
        message.result,
        'error_during_execution',
        message.session_id,
        costUsd,
      );
    }
    const parsed = params.schema.safeParse(message.structured_output);
    if (!parsed.success) {
      throw new AgentRunError(
        z.prettifyError(parsed.error),
        'invalid_output',
        message.session_id,
        costUsd,
      );
    }
    return {
      response: parsed.data,
      sessionId: message.session_id,
      costUsd,
      subagents,
    };
  }
  throw new AgentRunError(
    'Agent stream ended without a result message.',
    'no_result',
    sessionId,
    0,
  );
}
