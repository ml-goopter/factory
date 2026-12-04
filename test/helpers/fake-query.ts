import type {
  Options,
  SDKMessage,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';

import type {QueryFn} from '../../src/agent.js';

export interface QueryCall {
  prompt: string;
  options?: Options;
}

export type FakeQuery = QueryFn & {calls: QueryCall[]};

export function fakeQuery(
  script: (
    params: QueryCall,
  ) => Promise<Partial<SDKResultMessage>> | Partial<SDKResultMessage>,
  opts: {before?: SDKMessage[]} = {},
): FakeQuery {
  const calls: QueryCall[] = [];
  const fn = async function* (params: QueryCall): AsyncIterable<SDKMessage> {
    calls.push(params);
    const overrides = await script(params);
    for (const message of opts.before ?? []) {
      yield message;
    }
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-1',
      total_cost_usd: 0.01,
      num_turns: 1,
      result: '',
      ...overrides,
    } as unknown as SDKMessage;
  };
  return Object.assign(fn, {calls});
}
