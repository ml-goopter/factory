import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ReviewAgentOutput, ReviewRequest} from '../src/contracts.js';
import {REVIEW_SYSTEM_PROMPT, renderReviewPrompt} from '../src/prompts.js';
import {REVIEW_MAX_TURNS, reviewPermission, runReview} from '../src/review.js';
import {fakeQuery} from './helpers/fake-query.js';

const model = {model: 'claude-opus-5-5', effort: 'xhigh' as const};

const STATIC = ['npx gts lint'];

function request(): ReviewRequest {
  return {
    task: {
      id: 't-1',
      title: 'Add greeting',
      goal: 'Print a friendly greeting from the CLI entry point',
      acceptanceCriteria: ['running the CLI prints hello'],
      scope: {include: ['src/**']},
    },
    round: 2,
    changes: {
      files: [{path: 'src/cli.ts', status: 'modified'}],
      diff: '+console.log("hello")',
      outOfScope: [],
    },
    staticChecks: [],
    testsRun: [{command: 'npm test -- foo', passed: true, summary: '1 passed'}],
    priorFindings: [
      {
        id: 'F1',
        severity: 'important',
        category: 'tests',
        file: 'src/cli.ts',
        claim: 'No test covers the greeting',
        evidence: 'test/ has no cli test',
      },
    ],
    disputes: [{findingId: 'F1', note: 'test/cli.test.ts covers it'}],
  };
}

const output: ReviewAgentOutput = {
  findings: [
    {
      severity: 'minor',
      category: 'style',
      file: 'src/cli.ts',
      line: 3,
      claim: 'Greeting is not capitalised',
      evidence: 'src/cli.ts:3 prints "hello"',
    },
  ],
  priorStatus: [{findingId: 'F1', status: 'withdrawn'}],
  strengths: ['The greeting is printed from the entry point'],
  declinedToJudge: ['Localised greetings: the task asks for English only'],
};

function decide(toolName: string, input: Record<string, unknown>) {
  const canUse = reviewPermission(request(), STATIC);
  return canUse(toolName, input, {
    signal: new AbortController().signal,
    toolUseID: 'tu-1',
    requestId: 'r-1',
  });
}

void test('reviewPermission allows git read commands, listed tests and static commands', async () => {
  for (const command of [
    'git diff main',
    '  git show HEAD  ',
    'git log --oneline',
    'git log --oneline -5 -- src/a.ts',
    'git diff main...HEAD',
    'git status',
    'git diff --cached HEAD',
    'npm test -- foo',
    'npx gts lint',
  ]) {
    const input = {command};
    assert.deepEqual(
      await decide('Bash', input),
      {behavior: 'allow', updatedInput: input},
      command,
    );
  }
});

void test('reviewPermission allows the read tools', async () => {
  for (const tool of ['Read', 'Grep', 'Glob']) {
    const input = {file_path: 'src/cli.ts'};
    assert.deepEqual(await decide(tool, input), {
      behavior: 'allow',
      updatedInput: input,
    });
  }
});

void test('reviewPermission allows the StructuredOutput tool', async () => {
  const input = {findings: [], priorStatus: []};
  assert.deepEqual(await decide('StructuredOutput', input), {
    behavior: 'allow',
    updatedInput: input,
  });
});

void test('reviewPermission denies writes, unlisted commands and chained commands', async () => {
  const denied = {behavior: 'deny', message: 'Review is read-only'};
  for (const command of [
    'rm -rf x',
    'git commit -m x',
    'npm test',
    'npm test -- foo && rm -rf x',
    'git diff; rm -rf x',
    'git log | sh',
    'git status\nrm -rf x',
    'git diff && git commit -m x',
    'git log & rm -rf x',
    'git diff > src/cli.ts',
    'git show $(rm -rf x)',
    'git log `rm -rf x`',
    'git difftool',
    'git diff --output=src/cli.ts',
    'git log --format=x --output x',
    'git show --ext-diff',
    "git log '--output=x'",
    'git log --out""put x',
    'git diff \\--ext-diff',
    'git diff --out${X}put=o4',
    "git diff $'\\x2d-output=o5'",
    'git diff {--output=o6,-p}',
    'git diff --output$IFS"o9"',
  ]) {
    assert.deepEqual(await decide('Bash', {command}), denied, command);
  }
  assert.deepEqual(await decide('Bash', {}), denied);
  assert.deepEqual(
    await decide('Edit', {file_path: 'src/cli.ts', old_string: 'a'}),
    denied,
  );
  assert.deepEqual(
    await decide('Write', {file_path: 'src/x.ts', content: ''}),
    denied,
  );
});

void test('runReview passes the documented options and never resumes', async () => {
  const queryFn = fakeQuery(() => ({structured_output: output}));
  await runReview(request(), {
    worktreePath: '/work/run-1',
    model,
    staticCommands: STATIC,
    queryFn,
  });
  const {outputFormat, canUseTool, ...options} = queryFn.calls[0].options ?? {};
  assert.ok(outputFormat);
  assert.equal(typeof canUseTool, 'function');
  assert.equal(REVIEW_MAX_TURNS, 1000);
  assert.deepEqual(options, {
    cwd: '/work/run-1',
    model: 'claude-opus-5-5',
    effort: 'xhigh',
    tools: ['Read', 'Grep', 'Glob', 'Bash'],
    allowedTools: ['Read', 'Grep', 'Glob'],
    permissionMode: 'default',
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
    },
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 1000,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: REVIEW_SYSTEM_PROMPT,
    },
  });
  assert.ok(!('resume' in options));
  assert.ok(!('maxBudgetUsd' in options));
});

void test('runReview wires reviewPermission with the static commands', async () => {
  const queryFn = fakeQuery(() => ({structured_output: output}));
  await runReview(request(), {
    worktreePath: '/w',
    model,
    staticCommands: STATIC,
    queryFn,
  });
  const canUseTool = queryFn.calls[0].options?.canUseTool;
  assert.ok(canUseTool);
  const opts = {
    signal: new AbortController().signal,
    toolUseID: 'tu-1',
    requestId: 'r-1',
  };
  assert.equal(
    (await canUseTool('Bash', {command: 'npx gts lint'}, opts))?.behavior,
    'allow',
  );
  assert.equal(
    (await canUseTool('Bash', {command: 'rm -rf x'}, opts))?.behavior,
    'deny',
  );
});

void test('maxBudgetUsd is passed only when the context sets it', async () => {
  const queryFn = fakeQuery(() => ({structured_output: output}));
  await runReview(request(), {
    worktreePath: '/w',
    model,
    maxBudgetUsd: 1.25,
    staticCommands: [],
    queryFn,
  });
  assert.equal(queryFn.calls[0].options?.maxBudgetUsd, 1.25);
  assert.ok(!('resume' in (queryFn.calls[0].options ?? {})));
});

void test('the prompt carries the whole request as JSON under a Review heading', async () => {
  const queryFn = fakeQuery(() => ({structured_output: output}));
  const req = request();
  await runReview(req, {
    worktreePath: '/w',
    model,
    staticCommands: [],
    queryFn,
  });
  const prompt = queryFn.calls[0].prompt;
  assert.equal(prompt, renderReviewPrompt(req));
  assert.match(prompt, /^Review$/m);
  assert.ok(prompt.includes('```json\n' + JSON.stringify(req, null, 2)));
});

void test('returns an AgentCall whose findings have no ids', async () => {
  const queryFn = fakeQuery(() => ({
    structured_output: output,
    session_id: 'sess-9',
    total_cost_usd: 0.75,
  }));
  const req = request();
  const call = await runReview(req, {
    worktreePath: '/w',
    model,
    staticCommands: [],
    queryFn,
  });
  assert.deepEqual(call, {
    request: req,
    response: output,
    sessionId: 'sess-9',
    costUsd: 0.75,
  });
  for (const finding of call.response.findings) {
    assert.ok(!('id' in finding));
  }
});

void test('the system prompt covers the reviewer rules', () => {
  for (const phrase of [
    'acceptance criteria',
    'cannot edit files',
    'severity',
    'evidence',
    'testsRun',
    'prior finding',
    'dispute',
    'withdraw',
    'git diff --cached HEAD',
    'clarifications',
    'is not a deviation',
    'Never give feedback on code you did not read',
    'never call the change good without checking it',
  ]) {
    assert.ok(REVIEW_SYSTEM_PROMPT.includes(phrase), phrase);
  }
});

void test('the system prompt covers the superpowers checklist', () => {
  for (const phrase of [
    'Plan alignment',
    'justified improvement or a problematic departure',
    'Code quality',
    'proper error handling',
    'type safety',
    'DRY without premature abstraction',
    'edge cases',
    'Architecture',
    'scalability and performance',
    'security concerns',
    'Testing',
    'rather than mocks',
    'integration tests',
    'Production readiness',
    'migration strategy',
    'backward compatibility',
    'documentation',
    'no obvious bugs',
    'vision document',
    'a reasonable person using this software would expect',
    "the task's silence is not permission",
    'by their effect on that person',
    'in the task itself rather than in the change',
  ]) {
    assert.ok(REVIEW_SYSTEM_PROMPT.includes(phrase), phrase);
  }
});

void test('the system prompt defines critical, important and minor', () => {
  for (const phrase of [
    'critical (must fix: bugs, security issues, data loss risks, broken functionality)',
    'important (should fix: architecture problems, missing features',
    'poor error handling, test gaps)',
    'minor (nice to have: code style, optimisation opportunities, documentation polish)',
    'Critical and important findings block approval; minor findings never do',
    'never mark a nitpick critical or important',
    'A test the task asked for that is missing or did not run, or a claimed test that fails, is at least important',
    'Rerun any test from testsRun you rely on',
  ]) {
    assert.ok(REVIEW_SYSTEM_PROMPT.includes(phrase), phrase);
  }
  assert.ok(!/\bblocking\b|\bnit\b/.test(REVIEW_SYSTEM_PROMPT));
});

void test('the system prompt asks for strengths and declinedToJudge', () => {
  for (const phrase of [
    'In strengths, list what the change does well',
    'In declinedToJudge',
    'set aside as outside the task, one line each, with the reason',
    'Nothing you set aside is dropped silently',
    'an empty list means you set nothing aside',
  ]) {
    assert.ok(REVIEW_SYSTEM_PROMPT.includes(phrase), phrase);
  }
});

void test('the output schema requires the new severities, strengths and declinedToJudge', async () => {
  const queryFn = fakeQuery(() => ({structured_output: output}));
  await runReview(request(), {
    worktreePath: '/w',
    model,
    staticCommands: [],
    queryFn,
  });
  const format = queryFn.calls[0].options?.outputFormat;
  assert.ok(format);
  const schema = format.schema as {
    required: string[];
    properties: {
      findings: {items: {properties: {severity: {enum: string[]}}}};
    };
  };
  assert.deepEqual([...schema.required].sort(), [
    'declinedToJudge',
    'findings',
    'priorStatus',
    'strengths',
  ]);
  assert.deepEqual(schema.properties.findings.items.properties.severity.enum, [
    'critical',
    'important',
    'minor',
  ]);
});

void test('runReview rejects output with a legacy severity or without strengths', async () => {
  for (const structured of [
    {...output, findings: [{...output.findings[0], severity: 'nit'}]},
    {findings: [], priorStatus: [], declinedToJudge: []},
    {findings: [], priorStatus: [], strengths: []},
  ]) {
    const queryFn = fakeQuery(() => ({structured_output: structured}));
    await assert.rejects(
      runReview(request(), {
        worktreePath: '/w',
        model,
        staticCommands: [],
        queryFn,
      }),
      /invalid|expected|Invalid/,
    );
  }
});
