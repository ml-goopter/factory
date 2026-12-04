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

const UUID = '00000000-0000-0000-0000-000000000000';

export function toolUseMessage(
  parent: string | null,
  uses: {id: string; name: string}[],
): SDKMessage {
  return {
    type: 'assistant',
    parent_tool_use_id: parent,
    session_id: 'sess-1',
    uuid: UUID,
    message: {
      role: 'assistant',
      content: [
        {type: 'text', text: 'starting'},
        ...uses.map(({id, name}) => ({type: 'tool_use', id, name, input: {}})),
      ],
    },
  } as unknown as SDKMessage;
}

export function toolResultMessage(
  parent: string | null,
  results: {id: string; isError?: boolean}[],
): SDKMessage {
  return {
    type: 'user',
    parent_tool_use_id: parent,
    session_id: 'sess-1',
    uuid: UUID,
    message: {
      role: 'user',
      content: results.map(({id, isError}) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: 'done',
        ...(isError === undefined ? {} : {is_error: isError}),
      })),
    },
  } as unknown as SDKMessage;
}
