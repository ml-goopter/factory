import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {SDKMessage} from '@anthropic-ai/claude-agent-sdk';
import {z} from 'zod';

import {AgentRunError, runStructuredAgent} from '../src/agent.js';
import type {QueryFn} from '../src/agent.js';
import {
  fakeQuery,
  toolResultMessage,
  toolUseMessage,
} from './helpers/fake-query.js';

const schema = z.object({summary: z.string(), count: z.number()});

void test('returns the parsed structured output with session and cost', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: {summary: 'done', count: 3},
    session_id: 'sess-9',
    total_cost_usd: 0.25,
  }));
  const run = await runStructuredAgent({
    prompt: 'do it',
    schema,
    options: {cwd: '/tmp'},
    queryFn,
  });
  assert.deepEqual(run, {
    response: {summary: 'done', count: 3},
    sessionId: 'sess-9',
    costUsd: 0.25,
    subagents: 0,
  });
  assert.equal(queryFn.calls.length, 1);
  assert.equal(queryFn.calls[0].prompt, 'do it');
  assert.equal(queryFn.calls[0].options?.cwd, '/tmp');
});

void test('passes the schema as a json_schema output format', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: {summary: 'x', count: 1},
  }));
  await runStructuredAgent({prompt: 'p', schema, options: {}, queryFn});
  assert.deepEqual(queryFn.calls[0].options?.outputFormat, {
    type: 'json_schema',
    schema: z.toJSONSchema(schema, {target: 'draft-7'}),
  });
});

void test('names the draft-07 JSON Schema version in the output format', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: {summary: 'x', count: 1},
  }));
  await runStructuredAgent({prompt: 'p', schema, options: {}, queryFn});
  const format = queryFn.calls[0].options?.outputFormat as {
    schema: Record<string, unknown>;
  };
  assert.equal(
    format.schema.$schema,
    'http://json-schema.org/draft-07/schema#',
  );
});

void test('throws invalid_output when structured output fails the schema', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: {summary: 'x', count: 'many'},
    session_id: 'sess-2',
    total_cost_usd: 0.5,
  }));
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    (error: unknown) => {
      assert.ok(error instanceof AgentRunError);
      assert.equal(error.subtype, 'invalid_output');
      assert.equal(error.sessionId, 'sess-2');
      assert.equal(error.costUsd, 0.5);
      assert.match(error.message, /count/);
      return true;
    },
  );
});

void test('throws the result subtype for an error result', async () => {
  const queryFn = fakeQuery(() => ({
    subtype: 'error_max_budget_usd',
    is_error: true,
    errors: ['budget exhausted', 'stopped'],
    session_id: 'sess-3',
    total_cost_usd: 2,
  }));
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    (error: unknown) => {
      assert.ok(error instanceof AgentRunError);
      assert.equal(error.subtype, 'error_max_budget_usd');
      assert.equal(error.sessionId, 'sess-3');
      assert.equal(error.costUsd, 2);
      assert.equal(error.message, 'budget exhausted\nstopped');
      return true;
    },
  );
});

void test('names the subtype when an error result has no errors', async () => {
  const queryFn = fakeQuery(() => ({
    subtype: 'error_max_turns',
    is_error: true,
    errors: [],
  }));
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    {
      name: 'AgentRunError',
      subtype: 'error_max_turns',
      message: 'Agent run failed: error_max_turns',
    },
  );
});

void test('treats a success result flagged is_error as error_during_execution', async () => {
  const queryFn = fakeQuery(() => ({
    is_error: true,
    result: 'API error',
    session_id: 'sess-4',
  }));
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    {
      subtype: 'error_during_execution',
      message: 'API error',
      sessionId: 'sess-4',
    },
  );
});

void test('throws no_result when the stream ends without a result', async () => {
  const queryFn: QueryFn = async function* () {};
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    {subtype: 'no_result', sessionId: '', costUsd: 0},
  );
});

void test('no_result keeps a session id seen earlier in the stream', async () => {
  const queryFn: QueryFn = async function* () {
    yield {
      type: 'system',
      subtype: 'init',
      session_id: 'sess-5',
    } as unknown as SDKMessage;
  };
  await assert.rejects(
    runStructuredAgent({prompt: 'p', schema, options: {}, queryFn}),
    {subtype: 'no_result', sessionId: 'sess-5', costUsd: 0},
  );
});

void test('counts started top-level tool_use blocks named Task the same as Agent', async () => {
  const queryFn = fakeQuery(
    () => ({structured_output: {summary: 'x', count: 1}}),
    {
      before: [
        toolUseMessage(null, [
          {id: 'a', name: 'Agent'},
          {id: 'b', name: 'Task'},
        ]),
        toolUseMessage(null, [{id: 'c', name: 'Task'}]),
        toolResultMessage(null, [{id: 'a'}, {id: 'b'}, {id: 'c'}]),
      ],
    },
  );
  const run = await runStructuredAgent({
    prompt: 'p',
    schema,
    options: {},
    queryFn,
  });
  assert.equal(run.subagents, 3);
});

void test('ignores other tools and tool uses inside a subagent', async () => {
  const queryFn = fakeQuery(
    () => ({structured_output: {summary: 'x', count: 1}}),
    {
      before: [
        toolUseMessage(null, [
          {id: 'r', name: 'Read'},
          {id: 'b', name: 'Bash'},
          {id: 's', name: 'Skill'},
        ]),
        toolResultMessage(null, [{id: 'r'}, {id: 'b'}, {id: 's'}]),
        toolUseMessage(null, [{id: 'a', name: 'Agent'}]),
        toolUseMessage('a', [
          {id: 'n1', name: 'Agent'},
          {id: 'n2', name: 'Task'},
        ]),
        toolResultMessage('a', [{id: 'n1'}, {id: 'n2'}]),
        toolResultMessage(null, [{id: 'a'}]),
      ],
    },
  );
  const run = await runStructuredAgent({
    prompt: 'p',
    schema,
    options: {},
    queryFn,
  });
  assert.equal(run.subagents, 1);
});

void test('does not count a subagent call that was denied or has no result', async () => {
  const queryFn = fakeQuery(
    () => ({structured_output: {summary: 'x', count: 1}}),
    {
      before: [
        toolUseMessage(null, [
          {id: 'denied', name: 'Agent'},
          {id: 'ok', name: 'Agent'},
          {id: 'open', name: 'Task'},
        ]),
        toolResultMessage(null, [{id: 'denied', isError: true}, {id: 'ok'}]),
      ],
    },
  );
  const run = await runStructuredAgent({
    prompt: 'p',
    schema,
    options: {},
    queryFn,
  });
  assert.equal(run.subagents, 1);
});
