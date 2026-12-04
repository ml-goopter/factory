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
  for await (const message of params.queryFn({
    prompt: params.prompt,
    options,
  })) {
    if ('session_id' in message && typeof message.session_id === 'string') {
      sessionId = message.session_id;
    }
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
    return {response: parsed.data, sessionId: message.session_id, costUsd};
  }
  throw new AgentRunError(
    'Agent stream ended without a result message.',
    'no_result',
    sessionId,
    0,
  );
}
