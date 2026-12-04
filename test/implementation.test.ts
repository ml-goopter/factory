import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {
  ImplementationRequest,
  ImplementationResponse,
  TestSpec,
} from '../src/contracts.js';
import {runImplementation} from '../src/implementation.js';
import {
  IMPLEMENTATION_SYSTEM_PROMPT,
  implementationTestsPrompt,
  renderImplementationPrompt,
} from '../src/prompts.js';
import {RUN_TESTS_TOOL} from '../src/test-tool.js';
import {fakeQuery} from './helpers/fake-query.js';

const TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'];
const ALLOWED = ['Read', 'Glob', 'Grep'];

const model = {model: 'claude-opus-5-5', effort: 'high' as const};

function request(round = 1): ImplementationRequest {
  return {
    task: {
      id: 't-1',
      title: 'Add greeting',
      goal: 'Print a friendly greeting from the CLI entry point',
      acceptanceCriteria: ['running the CLI prints hello'],
      scope: {include: ['src/**']},
    },
    round,
    findingsToAddress:
      round === 1
        ? []
        : [
            {
              id: 'F1',
              severity: 'blocking',
              category: 'tests',
              file: 'src/cli.ts',
              claim: 'No test covers the greeting',
              evidence: 'test/ has no cli test',
            },
          ],
    failedChecks: [],
  };
}

const response: ImplementationResponse = {
  status: 'complete',
  summary: 'Added greeting',
  responses: [],
  testsRun: [{command: 'npm test', passed: true, summary: '3 passed'}],
  blockers: [],
};

void test('round 1 passes the documented options without resume', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/work/run-1',
    model,
    queryFn,
  });
  const {outputFormat, ...options} = queryFn.calls[0].options ?? {};
  assert.ok(outputFormat);
  assert.deepEqual(options, {
    cwd: '/work/run-1',
    model: 'claude-opus-5-5',
    effort: 'high',
    tools: TOOLS,
    allowedTools: ALLOWED,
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
  });
  assert.ok(!('resume' in options));
  assert.ok(!('maxBudgetUsd' in options));
});

void test('round 1 prompt carries the whole request under a Task heading', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  const req = request();
  await runImplementation(req, {worktreePath: '/w', model, queryFn});
  const prompt = queryFn.calls[0].prompt;
  assert.equal(prompt, renderImplementationPrompt(req, false));
  assert.match(prompt, /^Task$/m);
  assert.ok(prompt.includes(JSON.stringify(req, null, 2)));
  assert.ok(prompt.includes(req.task.goal));
});

void test('a resumed call passes resume and leaves the task out of the prompt', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  const req = request(2);
  await runImplementation(req, {
    worktreePath: '/w',
    sessionId: 'sess-1',
    model,
    queryFn,
  });
  const call = queryFn.calls[0];
  assert.equal(call.options?.resume, 'sess-1');
  assert.ok(!call.prompt.includes(req.task.goal));
  assert.match(call.prompt, /^Round 2$/m);
  assert.ok(
    call.prompt.includes(
      JSON.stringify(
        {
          round: 2,
          findingsToAddress: req.findingsToAddress,
          failedChecks: [],
        },
        null,
        2,
      ),
    ),
  );
});

void test('maxBudgetUsd is passed only when the context sets it', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    maxBudgetUsd: 2.5,
    queryFn,
  });
  assert.equal(queryFn.calls[0].options?.maxBudgetUsd, 2.5);
});

void test('returns an AgentCall with the request, parsed response, session and cost', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: response,
    session_id: 'sess-2',
    total_cost_usd: 0.5,
  }));
  const req = request();
  const call = await runImplementation(req, {
    worktreePath: '/w',
    model,
    queryFn,
  });
  assert.deepEqual(call, {
    request: req,
    response,
    sessionId: 'sess-2',
    costUsd: 0.5,
  });
});

void test('the system prompt covers the agent rules', () => {
  for (const phrase of [
    'git commit',
    'git push',
    'testsRun',
    'fixed',
    'disputed',
    'blocked',
    'blockers',
  ]) {
    assert.ok(IMPLEMENTATION_SYSTEM_PROMPT.includes(phrase), phrase);
  }
});

void test('the implementation system prompt says .factory.json must not be changed', () => {
  assert.ok(
    IMPLEMENTATION_SYSTEM_PROMPT.includes(
      'Never create, change or delete .factory.json at the repository root.',
    ),
  );
});

const testSpec: TestSpec = {
  command: 'npm test -- {suites}',
  suitePattern: 'test/[a-z-]+\\.test\\.ts',
};

function testsContext(): NonNullable<
  Parameters<typeof runImplementation>[1]['tests']
> {
  return {
    spec: testSpec,
    baseRef: 'HEAD',
    env: {},
    record: async () => {},
  };
}

void test('with tests the agent gets the run_tests server and permission', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    tests: testsContext(),
  });
  const options = queryFn.calls[0].options ?? {};
  assert.equal(RUN_TESTS_TOOL, 'mcp__factory_tests__run_tests');
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['factory_tests']);
  assert.equal(options.mcpServers?.factory_tests.type, 'sdk');
  assert.deepEqual(options.allowedTools, [...ALLOWED, RUN_TESTS_TOOL]);
  assert.deepEqual(options.tools, TOOLS);
  const prompt = options.systemPrompt;
  assert.ok(typeof prompt === 'object' && !Array.isArray(prompt));
  assert.ok(prompt.type === 'preset');
  assert.ok(prompt.append?.startsWith(IMPLEMENTATION_SYSTEM_PROMPT));
  assert.ok(prompt.append?.includes('run_tests'));
  assert.ok(prompt.append?.includes(testSpec.suitePattern));
  assert.ok(prompt.append?.includes('testSuites'));
});

void test('without tests there is no run_tests server, permission or prompt', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {worktreePath: '/w', model, queryFn});
  const options = queryFn.calls[0].options ?? {};
  assert.ok(!('mcpServers' in options));
  assert.ok(!options.allowedTools?.includes(RUN_TESTS_TOOL));
  assert.ok(!IMPLEMENTATION_SYSTEM_PROMPT.includes('run_tests'));
});

void test('the tests prompt explains the run_tests tool', () => {
  const text = implementationTestsPrompt(testSpec);
  for (const phrase of [
    'run_tests',
    'outside the sandbox',
    testSpec.suitePattern,
    'testSuites',
    'reset to its state before the run',
  ]) {
    assert.ok(text.includes(phrase), phrase);
  }
});
