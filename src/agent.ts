import {query, type Options} from '@anthropic-ai/claude-agent-sdk';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export interface AgentRunResult {
  readonly ok: boolean;
  readonly text: string;
  readonly sessionId: string;
  readonly numTurns: number;
  readonly costUsd: number;
}

export interface RunAgentOptions {
  readonly prompt: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly maxTurns?: number;
  readonly allowedTools?: string[];
  readonly sdkOptions?: Options;
}

export async function runAgent(
  options: RunAgentOptions,
): Promise<AgentRunResult> {
  const stream = query({
    prompt: options.prompt,
    options: {
      cwd: options.cwd,
      model: options.model ?? DEFAULT_MODEL,
      maxTurns: options.maxTurns,
      allowedTools: options.allowedTools,
      ...options.sdkOptions,
    },
  });

  for await (const message of stream) {
    if (message.type !== 'result') continue;
    if (message.subtype === 'success') {
      return {
        ok: !message.is_error,
        text: message.result,
        sessionId: message.session_id,
        numTurns: message.num_turns,
        costUsd: message.total_cost_usd,
      };
    }
    return {
      ok: false,
      text: message.errors.join('\n'),
      sessionId: message.session_id,
      numTurns: message.num_turns,
      costUsd: message.total_cost_usd,
    };
  }
  throw new Error('Agent stream ended without a result message.');
}
