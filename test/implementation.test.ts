import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CallerFiles} from '../src/caller-files.js';
import type {
  ImplementationRequest,
  ImplementationResponse,
  TestSpec,
} from '../src/contracts.js';
import {
  IMPLEMENTATION_MAX_TURNS,
  RUN_ENV,
  WORKER_AGENT,
  runImplementation,
} from '../src/implementation.js';
import {
  DELEGATION_PROMPT,
  IMPLEMENTATION_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
  implementationAppend,
  implementationTestsPrompt,
  renderImplementationPrompt,
  workerPrompt,
} from '../src/prompts.js';
import {RUN_TESTS_TOOL} from '../src/test-tool.js';
import {
  fakeQuery,
  toolResultMessage,
  toolUseMessage,
} from './helpers/fake-query.js';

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
              severity: 'important',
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
  const {outputFormat, env, ...options} = queryFn.calls[0].options ?? {};
  assert.ok(outputFormat);
  assert.ok(env);
  assert.equal(IMPLEMENTATION_MAX_TURNS, 1000);
  const description = options.agents?.[WORKER_AGENT]?.description;
  assert.equal(typeof description, 'string');
  assert.ok(description!.endsWith('It does not run the test suite.'));
  assert.deepEqual(options, {
    cwd: '/work/run-1',
    model: 'claude-opus-5-5',
    effort: 'high',
    tools: [...TOOLS, 'Agent'],
    allowedTools: [...ALLOWED, 'Agent'],
    disallowedTools: ['Agent(fork)'],
    permissionMode: 'acceptEdits',
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    },
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 1000,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: implementationAppend({}),
    },
    agents: {
      'factory-worker': {
        description,
        prompt: workerPrompt({}),
        model: 'inherit',
        disallowedTools: ['Agent', RUN_TESTS_TOOL],
      },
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

void test('a resumed prompt carries guidance only when present', () => {
  const withGuidance = renderImplementationPrompt(
    {...request(2), guidance: ['name it zebra-quokka']},
    true,
  );
  assert.ok(withGuidance.includes('"guidance"'));
  assert.ok(withGuidance.includes('name it zebra-quokka'));
  assert.ok(!renderImplementationPrompt(request(2), true).includes('guidance'));
});

void test('the implementation system prompt explains guidance', () => {
  for (const phrase of ['guidance', 'outranks your own assumptions']) {
    assert.ok(IMPLEMENTATION_SYSTEM_PROMPT.includes(phrase), phrase);
  }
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
  assert.deepEqual(options.allowedTools, [...ALLOWED, 'Agent', RUN_TESTS_TOOL]);
  assert.deepEqual(options.tools, [...TOOLS, 'Agent']);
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

function appendOf(options: {systemPrompt?: unknown}): string {
  const prompt = options.systemPrompt;
  assert.ok(typeof prompt === 'object' && prompt !== null);
  const append = (prompt as {append?: string}).append;
  assert.equal(typeof append, 'string');
  return append as string;
}

function workerPromptOf(options: {
  agents?: Record<string, {prompt: string}>;
}): string {
  const agent = options.agents?.[WORKER_AGENT];
  assert.ok(agent);
  return agent.prompt;
}

const caller: CallerFiles = {
  systemPrompt: 'USE TABS',
  plugin: {path: '/runs/x/caller/plugin', skills: ['caller:greet']},
};

void test('the agent env passes process.env through and sets the subagent switches', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {worktreePath: '/w', model, queryFn});
  const env = queryFn.calls[0].options?.env ?? {};
  assert.equal(env.PATH, process.env.PATH);
  const passed = Object.keys(process.env).filter(key => !(key in RUN_ENV));
  assert.ok(passed.length > 0);
  for (const key of passed) {
    assert.equal(env[key], process.env[key], key);
  }
  assert.deepEqual(
    Object.keys(env).sort(),
    [...new Set([...Object.keys(process.env), ...Object.keys(RUN_ENV)])].sort(),
  );
  assert.equal(env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, '1');
  assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  assert.equal(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '3');
  assert.equal(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
  assert.deepEqual(RUN_ENV, {
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '3',
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
  });
  assert.ok(Object.isFrozen(RUN_ENV));
});

void test('the worker cannot start subagents or run tests', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    tests: testsContext(),
  });
  const agent = queryFn.calls[0].options?.agents?.[WORKER_AGENT];
  assert.deepEqual(agent?.disallowedTools, ['Agent', RUN_TESTS_TOOL]);
  assert.ok(!('tools' in (agent ?? {})));
});

void test('without caller files there are no plugins, skills or Skill tool', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {worktreePath: '/w', model, queryFn});
  const options = queryFn.calls[0].options ?? {};
  assert.ok(!('plugins' in options));
  assert.ok(!('skills' in options));
  assert.deepEqual(options.tools, [...TOOLS, 'Agent']);
});

void test('caller files add the Skill tool, the plugin, its skills and the caller prompt', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    caller,
  });
  const options = queryFn.calls[0].options ?? {};
  assert.deepEqual(options.tools, [...TOOLS, 'Agent', 'Skill']);
  assert.ok(!options.allowedTools?.includes('Skill'));
  assert.deepEqual(options.plugins, [
    {type: 'local', path: '/runs/x/caller/plugin', skipMcpDiscovery: true},
  ]);
  assert.deepEqual(options.skills, ['caller:greet']);
  const append = appendOf(options);
  assert.ok(append.startsWith(IMPLEMENTATION_SYSTEM_PROMPT));
  assert.ok(append.endsWith('\n\nUSE TABS'));
  const worker = workerPromptOf(options);
  assert.ok(worker.startsWith(WORKER_SYSTEM_PROMPT));
  assert.ok(worker.endsWith('\n\nUSE TABS'));
});

void test('a caller prompt without skills adds no plugin or Skill tool', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    caller: {systemPrompt: 'USE TABS'},
  });
  const options = queryFn.calls[0].options ?? {};
  assert.deepEqual(options.tools, [...TOOLS, 'Agent']);
  assert.ok(!('plugins' in options));
  assert.ok(!('skills' in options));
  assert.ok(appendOf(options).endsWith('\n\nUSE TABS'));
});

void test('tests and caller files: the tests prompt goes to the main agent only, before the caller text', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    tests: testsContext(),
    caller,
  });
  const options = queryFn.calls[0].options ?? {};
  assert.deepEqual(options.allowedTools, [...ALLOWED, 'Agent', RUN_TESTS_TOOL]);
  const testsText = implementationTestsPrompt(testSpec);
  const append = appendOf(options);
  assert.ok(append.includes(testsText));
  assert.ok(append.indexOf(testsText) < append.indexOf('USE TABS'));
  assert.equal(
    append,
    implementationAppend({tests: testSpec, callerPrompt: 'USE TABS'}),
  );
  const worker = workerPromptOf(options);
  assert.ok(!worker.includes(testsText));
  assert.ok(!worker.includes('run_tests'));
  assert.equal(worker, workerPrompt({callerPrompt: 'USE TABS'}));
});

void test('a resumed call passes the same agents, system prompt and plugins as round 1', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
    tests: testsContext(),
    caller,
  });
  await runImplementation(request(2), {
    worktreePath: '/w',
    sessionId: 'sess-1',
    model,
    queryFn,
    tests: testsContext(),
    caller,
  });
  const [first, second] = queryFn.calls.map(call => call.options ?? {});
  assert.equal(second.resume, 'sess-1');
  assert.deepEqual(second.agents, first.agents);
  assert.deepEqual(second.systemPrompt, first.systemPrompt);
  assert.deepEqual(second.plugins, first.plugins);
  assert.ok(second.plugins);
});

void test('implementationAppend and workerPrompt join their parts in order', () => {
  assert.equal(
    implementationAppend({}),
    `${IMPLEMENTATION_SYSTEM_PROMPT} ${DELEGATION_PROMPT}`,
  );
  assert.equal(
    implementationAppend({tests: testSpec, callerPrompt: 'X'}),
    `${IMPLEMENTATION_SYSTEM_PROMPT} ${implementationTestsPrompt(testSpec)} ${DELEGATION_PROMPT}\n\nX`,
  );
  assert.equal(workerPrompt({}), WORKER_SYSTEM_PROMPT);
  assert.equal(
    workerPrompt({callerPrompt: 'X'}),
    `${WORKER_SYSTEM_PROMPT}\n\nX`,
  );
});

void test('the delegation prompt names the worker and says when to use it', () => {
  for (const phrase of [
    'factory-worker',
    'Agent',
    'independent',
    'read-only search',
    'yourself',
    'overlapping files',
    "check each subagent's changes",
    'final JSON response',
    'Subagents do not run the test suite; you run it after they finish.',
    'in the same turn as you start subagents',
    'while any subagent is running',
    'run the tests once over the combined change',
  ]) {
    assert.ok(DELEGATION_PROMPT.includes(phrase), phrase);
  }
});

void test('the worker prompt carries the factory rules for a subagent', () => {
  for (const phrase of [
    'git worktree',
    'task scope',
    '.factory.json',
    'git commit',
    'push',
    'branches',
    'files you changed',
    'Do not run the test suite; the main agent runs it after you finish.',
    'Say which test files you added or changed.',
  ]) {
    assert.ok(WORKER_SYSTEM_PROMPT.includes(phrase), phrase);
  }
});

void test('the returned call counts the top-level subagents that started', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}), {
    before: [
      toolUseMessage(null, [{id: 'tu-1', name: 'Agent'}]),
      toolUseMessage(null, [{id: 'tu-2', name: 'Agent'}]),
      toolUseMessage('tu-1', [{id: 'tu-3', name: 'Agent'}]),
      toolResultMessage('tu-1', [{id: 'tu-3'}]),
      toolResultMessage(null, [{id: 'tu-1'}, {id: 'tu-2', isError: false}]),
    ],
  });
  const call = await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
  });
  assert.equal(call.subagents, 2);
});

void test('a call that starts no subagent has no subagents key', async () => {
  const queryFn = fakeQuery(() => ({structured_output: response}));
  const call = await runImplementation(request(), {
    worktreePath: '/w',
    model,
    queryFn,
  });
  assert.ok(!('subagents' in call));
});
