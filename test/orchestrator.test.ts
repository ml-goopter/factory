import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {
  McpSdkServerConfigWithInstance,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import type {
  AgentTestRun,
  Finding,
  ImplementationResponse,
  PipelineRequest,
  RepoProfile,
  ReviewAgentOutput,
} from '../src/contracts.js';
import {answerBlockedRun} from '../src/answer.js';
import {NO_PROGRESS} from '../src/decide.js';
import {git} from '../src/git.js';
import {continueRun, resumeRun, runPipeline} from '../src/orchestrator.js';
import {loadState, saveState} from '../src/run-store.js';
import {REVIEW_SYSTEM_PROMPT} from '../src/prompts.js';
import {fakeQuery} from './helpers/fake-query.js';
import type {QueryCall} from './helpers/fake-query.js';
import {addLinkedWorktree, makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

const STATIC_COMMAND = 'test ! -f bad.txt';

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_PROFILE: RepoProfile = {
  checks: [{name: 'no-bad', command: STATIC_COMMAND, fix: 'true'}],
};

async function setup(
  profile: RepoProfile | null = DEFAULT_PROFILE,
): Promise<{repo: string; home: string}> {
  const files: Record<string, string> = {'README.md': '# Readme\n'};
  if (profile) files['.factory.json'] = JSON.stringify(profile);
  const repo = await makeTempRepo(files);
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-home-'));
  cleanup.push(repo, home);
  return {repo, home};
}

function request(
  repo: string,
  limits: PipelineRequest['limits'] = {},
): PipelineRequest {
  return {
    task: {
      id: 'greet',
      title: 'Add greeting',
      goal: 'Write a greeting file',
      acceptanceCriteria: ['hello.txt exists'],
      scope: {include: ['**']},
    },
    repo: {path: repo, baseRef: 'main'},
    limits,
  };
}

function isReview(call: QueryCall): boolean {
  const prompt = call.options?.systemPrompt;
  return (
    typeof prompt === 'object' &&
    !Array.isArray(prompt) &&
    prompt.type === 'preset' &&
    prompt.append === REVIEW_SYSTEM_PROMPT
  );
}

function implemented(
  overrides: Partial<ImplementationResponse> = {},
): Partial<SDKResultMessage> {
  return {
    session_id: 'impl-sess',
    structured_output: {
      status: 'complete',
      summary: 'done',
      responses: [],
      testsRun: [],
      blockers: [],
      ...overrides,
    },
  } as Partial<SDKResultMessage>;
}

function reviewed(
  output: Partial<ReviewAgentOutput>,
  session = 'review-sess',
): Partial<SDKResultMessage> {
  return {
    session_id: session,
    structured_output: {
      findings: [],
      priorStatus: [],
      strengths: [],
      declinedToJudge: [],
      ...output,
    },
  } as Partial<SDKResultMessage>;
}

const blocking: Omit<Finding, 'id'> = {
  severity: 'important',
  category: 'correctness',
  file: 'hello.txt',
  claim: 'Greeting is wrong',
  evidence: 'hello.txt says bye',
};

function nit(claim: string): Omit<Finding, 'id'> {
  return {
    severity: 'minor',
    category: 'style',
    file: 'hello.txt',
    claim,
    evidence: 'hello.txt:1',
  };
}

async function writeGreeting(call: QueryCall, text = 'hello\n') {
  await writeFile(path.join(call.options!.cwd!, 'hello.txt'), text);
}

void test('approves in round 1 and commits the written file', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.branch, 'factory/greet');
  assert.equal(response.rounds.length, 1);
  assert.equal(response.worktreePath, path.join(home, 'work', response.runId));
  assert.ok(response.commit);
  const files = await git(response.worktreePath, [
    'show',
    '--name-only',
    '--format=',
    response.commit,
  ]);
  assert.deepEqual(files.trim().split('\n'), ['hello.txt']);
  const message = await git(response.worktreePath, [
    'log',
    '-1',
    '--format=%B',
    response.commit,
  ]);
  assert.equal(message.trim(), `Add greeting\n\nfactory run ${response.runId}`);
  assert.ok(
    await exists(path.join(home, 'runs', response.runId, 'response.json')),
  );
  assert.ok(
    await exists(path.join(home, 'runs', response.runId, 'state.json')),
  );
  assert.ok(Math.abs(response.totalCostUsd - 0.02) < 1e-9);
});

void test('runPipeline uses the given run id', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const runId = '20261203T101010-abcdef';
  const response = await runPipeline(
    request(repo),
    {queryFn: fake, factoryHome: home},
    {runId},
  );
  assert.equal(response.runId, runId);
  assert.equal(response.outcome, 'approved');
  assert.ok(await exists(path.join(home, 'runs', runId, 'state.json')));
});

void test('runPipeline rejects an invalid given run id', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async () => implemented());
  await assert.rejects(
    runPipeline(
      request(repo),
      {queryFn: fake, factoryHome: home},
      {runId: '../x'},
    ),
    {message: 'Run ../x not found'},
  );
  assert.equal(await exists(path.join(home, 'runs')), false);
});

void test('passes only check commands to the review permission', async () => {
  const {repo, home} = await setup();
  const decisions: string[] = [];
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      const canUse = call.options!.canUseTool!;
      for (const command of [STATIC_COMMAND, 'true']) {
        const result = await canUse(
          'Bash',
          {command},
          {
            signal: new AbortController().signal,
            toolUseID: 'tu-1',
            requestId: 'r-1',
          },
        );
        decisions.push(`${command}:${result?.behavior}`);
      }
      return reviewed({});
    }
    await writeGreeting(call);
    return implemented();
  });
  await runPipeline(request(repo), {queryFn: fake, factoryHome: home});
  assert.deepEqual(decisions, [`${STATIC_COMMAND}:allow`, 'true:deny']);
});

void test('resolves a blocking finding in round 2', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return reviews === 1
        ? reviewed({findings: [blocking]}, 'review-1')
        : reviewed(
            {priorStatus: [{findingId: 'F1', status: 'resolved'}]},
            'review-2',
          );
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.deepEqual(response.openFindings, []);
  const implCalls = fake.calls.filter(call => !isReview(call));
  const reviewCalls = fake.calls.filter(isReview);
  assert.equal(implCalls[0].options?.resume, undefined);
  assert.equal(implCalls[1].options?.resume, 'impl-sess');
  assert.equal(reviewCalls[1].options?.resume, undefined);
  const round2 = response.rounds[1];
  assert.deepEqual(
    round2.implementation.request.findingsToAddress.map(f => f.id),
    ['F1'],
  );
  assert.deepEqual(round2.implementation.request.failedChecks, []);
  assert.deepEqual(
    round2.review?.request.priorFindings.map(f => f.id),
    ['F1'],
  );
  assert.equal(response.rounds[0].review?.response.findings[0].id, 'F1');
});

void test('sends disputed notes to the next review', async () => {
  const {repo, home} = await setup();
  let impls = 0;
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return reviews === 1
        ? reviewed({findings: [blocking]})
        : reviewed({priorStatus: [{findingId: 'F1', status: 'withdrawn'}]});
    }
    impls += 1;
    await writeGreeting(call);
    return impls === 1
      ? implemented()
      : implemented({
          responses: [
            {findingId: 'F1', action: 'disputed', note: 'it says hello'},
          ],
        });
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.deepEqual(response.rounds[1].review?.request.disputes, [
    {findingId: 'F1', note: 'it says hello'},
  ]);
});

void test('retries a failed static check once within the round', async () => {
  const {repo, home} = await setup();
  let impls = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    impls += 1;
    const cwd = call.options!.cwd!;
    if (impls === 1) {
      await writeFile(path.join(cwd, 'bad.txt'), 'bad\n');
    } else {
      await unlink(path.join(cwd, 'bad.txt'));
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 1);
  const round = response.rounds[0];
  assert.equal(round.staticCheck.response.passed, false);
  assert.ok(round.staticRetry);
  assert.equal(round.staticRetry.staticCheck.response.passed, true);
  assert.equal(round.staticRetry.implementation.request.round, 1);
  assert.deepEqual(
    round.staticRetry.implementation.request.failedChecks.map(c => c.name),
    ['no-bad'],
  );
  const implCalls = fake.calls.filter(call => !isReview(call));
  assert.equal(implCalls[1].options?.resume, 'impl-sess');
  assert.ok(round.review);
});

void test('an out-of-scope write is explained in the retry failedChecks', async () => {
  const {repo, home} = await setup();
  let impls = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    impls += 1;
    const cwd = call.options!.cwd!;
    if (impls === 1) {
      await writeFile(path.join(cwd, 'README.md'), '# Changed\n');
    } else {
      await git(cwd, ['checkout', 'main', '--', 'README.md']);
    }
    await writeGreeting(call);
    return implemented();
  });
  const req = request(repo);
  req.task.scope = {include: ['hello.txt']};
  const response = await runPipeline(req, {queryFn: fake, factoryHome: home});
  assert.equal(response.outcome, 'approved');
  const retry = response.rounds[0].staticRetry;
  assert.ok(retry);
  const scope = retry.implementation.request.failedChecks.find(
    check => check.name === 'scope',
  );
  assert.ok(scope);
  assert.equal(scope.exitCode, 1);
  assert.match(scope.outputTail, /README\.md/);
  assert.ok(
    fake.calls.filter(call => !isReview(call))[1].prompt.includes('README.md'),
  );
});

void test('a second static failure uses the round without review', async () => {
  const {repo, home} = await setup();
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    implementations += 1;
    const bad = path.join(call.options!.cwd!, 'bad.txt');
    if (implementations <= 2) {
      await writeFile(bad, `bad ${implementations}\n`);
    } else {
      await rm(bad, {force: true});
      await writeGreeting(call);
    }
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.equal(fake.calls.filter(isReview).length, 1);
  assert.equal(response.rounds[0].review, undefined);
  assert.deepEqual(
    response.rounds[1].implementation.request.failedChecks.map(c => c.name),
    ['no-bad'],
  );
});

void test('two failing checks with the same changes end the run blocked', async () => {
  const {repo, home} = await setup();
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    implementations += 1;
    await writeFile(path.join(call.options!.cwd!, 'bad.txt'), 'bad\n');
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.equal(
    response.error,
    'No progress: the last two check attempts failed the same checks with the same changes',
  );
  assert.equal(response.rounds.length, 1);
  assert.equal(implementations, 2);
  assert.equal(response.commit, undefined);
});

void test('a no-progress stop reports the agent blockers and keeps the error', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeFile(path.join(call.options!.cwd!, 'bad.txt'), 'bad\n');
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.deepEqual(response.blockers, []);
  assert.equal(response.error, NO_PROGRESS);
});

void test('a failing check whose changes differ keeps the run going', async () => {
  const {repo, home} = await setup();
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    implementations += 1;
    const cwd = call.options!.cwd!;
    if (implementations <= 3) {
      await writeFile(path.join(cwd, 'bad.txt'), `bad ${implementations}\n`);
    } else {
      await rm(path.join(cwd, 'bad.txt'), {force: true});
      await writeGreeting(call);
    }
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.equal(response.error, undefined);
});

void test('keeps running rounds past round 3 until the open finding is resolved', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      if (reviews === 1) return reviewed({findings: [blocking]});
      return reviewed({
        priorStatus: [
          {findingId: 'F1', status: reviews < 4 ? 'unresolved' : 'resolved'},
        ],
      });
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 4);
  assert.deepEqual(response.openFindings, []);
  assert.ok(response.commit);
});

void test('ends with the open finding when the budget runs out', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return reviews === 1
        ? reviewed({findings: [blocking]})
        : reviewed({priorStatus: [{findingId: 'F1', status: 'unresolved'}]});
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo, {maxBudgetUsd: 0.06}), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'budget_exceeded');
  assert.equal(response.commit, undefined);
  assert.equal(response.rounds.length, 3);
  assert.deepEqual(
    response.openFindings.map(f => f.id),
    ['F1'],
  );
  assert.deepEqual(response.blockers, [
    'F1 (important) hello.txt: Greeting is wrong',
  ]);
  const log = await git(response.worktreePath, ['log', '--format=%s']);
  assert.deepEqual(log.trim().split('\n'), ['Initial commit']);
});

void test('a blocked run lists the agent blockers, then the open findings', async () => {
  const {repo, home} = await setup();
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({findings: [blocking]});
    implementations += 1;
    if (implementations === 2) {
      return implemented({status: 'blocked', blockers: ['which greeting?']});
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.deepEqual(response.blockers, [
    'which greeting?',
    'F1 (important) hello.txt: Greeting is wrong',
  ]);
});

void test('a critical finding blocks approval and minor findings do not', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const critical = {...blocking, severity: 'critical' as const, line: 1};
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return reviews === 1
        ? reviewed({findings: [nit('style'), critical]})
        : reviewed({
            findings: [nit('later style')],
            priorStatus: [{findingId: 'F2', status: 'resolved'}],
          });
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.deepEqual(
    response.rounds[1].implementation.request.findingsToAddress.map(f => [
      f.id,
      f.severity,
    ]),
    [['F2', 'critical']],
  );
  assert.deepEqual(
    response.nits.map(f => [f.id, f.severity]),
    [
      ['F1', 'minor'],
      ['F3', 'minor'],
    ],
  );
  assert.deepEqual(response.openFindings, []);
  assert.equal('blockers' in response, false);
});

void test('approves in round 1 when the review has only minor findings', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({findings: [nit('style')]});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 1);
  assert.deepEqual(
    response.nits.map(f => f.claim),
    ['style'],
  );
});

void test('the round review keeps strengths and declinedToJudge', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      return reviewed({
        strengths: ['Writes the file the task asks for'],
        declinedToJudge: ['File encoding: the task names no encoding'],
      });
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const review = response.rounds[0].review?.response;
  assert.deepEqual(review?.strengths, ['Writes the file the task asks for']);
  assert.deepEqual(review?.declinedToJudge, [
    'File encoding: the task names no encoding',
  ]);
  const state = await loadState(path.join(home, 'runs'), response.runId);
  assert.deepEqual(state.rounds[0].review?.response.strengths, [
    'Writes the file the task asks for',
  ]);
});

void test('collects nits from every round and never sends them back', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return reviews === 1
        ? reviewed({findings: [blocking, nit('first nit')]})
        : reviewed({
            findings: [nit('second nit')],
            priorStatus: [{findingId: 'F1', status: 'resolved'}],
          });
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.deepEqual(
    response.nits.map(f => f.claim),
    ['first nit', 'second nit'],
  );
  for (const round of response.rounds) {
    for (const finding of round.implementation.request.findingsToAddress) {
      assert.equal(finding.severity, 'important');
    }
  }
  assert.ok(!fake.calls.some(call => call.prompt.includes('first nit')));
});

void test('a blocked implementation ends the run without review', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    return implemented({status: 'blocked', blockers: ['no access']});
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.equal(response.commit, undefined);
  assert.equal(fake.calls.filter(isReview).length, 0);
  assert.deepEqual(response.blockers, ['no access']);
});

void test('a blocked retry reports the retry blockers', async () => {
  const {repo, home} = await setup();
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    implementations += 1;
    if (implementations === 1) {
      await writeFile(path.join(call.options!.cwd!, 'bad.txt'), 'bad\n');
      return implemented({blockers: ['first attempt']});
    }
    return implemented({status: 'blocked', blockers: ['retry stuck']});
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.equal(implementations, 2);
  assert.ok(response.rounds[0].staticRetry);
  assert.deepEqual(response.blockers, ['retry stuck']);
});

void test('answers reach the implementation and review requests', async () => {
  const {repo, home} = await setup();
  const blocked = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    return implemented({status: 'blocked', blockers: ['which name?']});
  });
  const first = await runPipeline(request(repo), {
    queryFn: blocked,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'blocked');
  const runsDir = path.join(home, 'runs');
  const state = await loadState(runsDir, first.runId);
  const at = '2026-12-07T00:00:00.000Z';
  state.answers = [
    {round: 2, text: 'first', at},
    {round: 2, text: 'second', at},
  ];
  state.round = 2;
  state.step = 'implementation';
  await saveState(runsDir, state);
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await resumeRun(first.runId, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds.find(r => r.round === 2);
  assert.ok(round);
  assert.deepEqual(round.implementation.request.guidance, ['first', 'second']);
  assert.ok(round.review);
  assert.deepEqual(round.review.request.clarifications, ['first', 'second']);
  assert.equal(response.answers?.length, 2);
  const call = fake.calls.filter(c => !isReview(c))[0];
  assert.ok(call.prompt.includes('"guidance"'));
  assert.equal(call.options?.resume, 'impl-sess');
});

void test('a static retry request carries guidance', async () => {
  const {repo, home} = await setup();
  const blocked = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    return implemented({status: 'blocked', blockers: ['which name?']});
  });
  const first = await runPipeline(request(repo), {
    queryFn: blocked,
    factoryHome: home,
  });
  const runsDir = path.join(home, 'runs');
  const state = await loadState(runsDir, first.runId);
  state.answers = [
    {round: 2, text: 'retry answer', at: '2026-12-07T00:00:00.000Z'},
  ];
  state.round = 2;
  state.step = 'implementation';
  await saveState(runsDir, state);
  let implementations = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    implementations += 1;
    const bad = path.join(call.options!.cwd!, 'bad.txt');
    if (implementations === 1) {
      await writeFile(bad, 'bad\n');
    } else {
      await rm(bad, {force: true});
      await writeGreeting(call);
    }
    return implemented();
  });
  const response = await resumeRun(first.runId, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds.find(r => r.round === 2);
  assert.ok(round?.staticRetry);
  assert.deepEqual(round.staticRetry.implementation.request.guidance, [
    'retry answer',
  ]);
  assert.ok(
    fake.calls.filter(c => !isReview(c))[1].prompt.includes('retry answer'),
  );
});

void test('an answered no-progress stop can go on to approval', async () => {
  const {repo, home} = await setup();
  const stuck = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeFile(path.join(call.options!.cwd!, 'bad.txt'), 'bad\n');
    return implemented();
  });
  const first = await runPipeline(request(repo), {
    queryFn: stuck,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'blocked');
  assert.equal(first.error, NO_PROGRESS);
  const runsDir = path.join(home, 'runs');
  await answerBlockedRun(
    runsDir,
    first.runId,
    'delete bad.txt and write hello.txt',
    new Date('2026-12-07T00:00:00.000Z'),
    'user',
  );
  const fixed = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await rm(path.join(call.options!.cwd!, 'bad.txt'), {force: true});
    await writeGreeting(call);
    return implemented();
  });
  const response = await resumeRun(first.runId, {
    queryFn: fixed,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.error, undefined);
  assert.equal('blockers' in response, false);
  const round = response.rounds.find(r => r.round === 2);
  assert.ok(round);
  assert.deepEqual(round.implementation.request.guidance, [
    'delete bad.txt and write hello.txt',
  ]);
  assert.deepEqual(
    round.implementation.request.failedChecks.map(check => check.name),
    ['no-bad'],
  );
  assert.equal(
    fixed.calls.filter(c => !isReview(c))[0].options?.resume,
    'impl-sess',
  );
});

void test('a reopened run that stopped and resumes plainly keeps its answers', async () => {
  const {repo, home} = await setup();
  const blocked = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    return implemented({status: 'blocked', blockers: ['which name?']});
  });
  const first = await runPipeline(request(repo), {
    queryFn: blocked,
    factoryHome: home,
  });
  const runsDir = path.join(home, 'runs');
  const at = new Date('2026-12-07T00:00:00.000Z');
  await answerBlockedRun(runsDir, first.runId, 'hello.txt', at, 'user');
  const killed = fakeQuery(() => {
    throw new Error('process killed');
  });
  const stopped = await resumeRun(first.runId, {
    queryFn: killed,
    factoryHome: home,
  });
  assert.equal(stopped.outcome, 'error');
  const state = await loadState(runsDir, first.runId);
  assert.equal(state.step, 'implementation');
  await assert.rejects(answerBlockedRun(runsDir, first.runId, 'again', at), {
    message: `Run ${first.runId} did not stop as blocked`,
  });
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await resumeRun(first.runId, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds.find(r => r.round === 2);
  assert.ok(round?.review);
  assert.deepEqual(round.implementation.request.guidance, ['hello.txt']);
  assert.deepEqual(round.review.request.clarifications, ['hello.txt']);
  assert.ok(
    fake.calls.filter(c => !isReview(c))[0].prompt.includes('hello.txt'),
  );
  assert.deepEqual(
    response.answers?.map(answer => answer.text),
    ['hello.txt'],
  );
});

void test('a run without answers sends no guidance or clarifications', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds[0];
  assert.equal('guidance' in round.implementation.request, false);
  assert.ok(round.review);
  assert.equal('clarifications' in round.review.request, false);
  assert.equal('answers' in response, false);
});

void test('an approved run has no blockers key', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal('blockers' in response, false);
});

void test('an agent out of budget ends the run as budget_exceeded', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(() => ({
    subtype: 'error_max_budget_usd',
    errors: [],
    session_id: 'impl-sess',
    total_cost_usd: 0.5,
  }));
  const response = await runPipeline(request(repo, {maxBudgetUsd: 0.5}), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'budget_exceeded');
  assert.ok(Math.abs(response.totalCostUsd - 0.5) < 1e-9);
  assert.equal(response.commit, undefined);
});

void test('an existing factory branch ends the run before any work', async () => {
  const {repo, home} = await setup();
  await git(repo, ['branch', 'factory/greet']);
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    `Branch factory/greet already exists. Remove its worktree (git -C ${repo} worktree remove --force <path>), then delete the branch (git -C ${repo} branch -D factory/greet), or use a new task id.`,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
  assert.ok(
    await exists(path.join(home, 'runs', response.runId, 'response.json')),
  );
});

void test('passes the remaining budget to each call', async () => {
  const {repo, home} = await setup();
  let reviews = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      reviews += 1;
      return {
        ...reviewed(reviews === 1 ? {findings: [blocking]} : {}),
        total_cost_usd: 0.4,
      };
    }
    await writeGreeting(call);
    return {...implemented(), total_cost_usd: 0.4};
  });
  const response = await runPipeline(request(repo, {maxBudgetUsd: 1}), {
    queryFn: fake,
    factoryHome: home,
  });
  const budgets = fake.calls.map(call => call.options?.maxBudgetUsd ?? NaN);
  assert.ok(Math.abs(budgets[0] - 1) < 1e-9);
  assert.ok(Math.abs(budgets[1] - 0.6) < 1e-9);
  assert.ok(Math.abs(budgets[2] - 0.2) < 1e-9);
  assert.equal(fake.calls.length, 3);
  assert.equal(response.outcome, 'budget_exceeded');
  assert.ok(Math.abs(response.totalCostUsd - 1.2) < 1e-9);
});

void test('a review that writes to the worktree ends the run as error', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      await writeFile(path.join(call.options!.cwd!, 'sneaky.txt'), 'x\n');
      return reviewed({});
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'review agent modified the worktree');
  assert.equal(response.commit, undefined);
  assert.ok(Math.abs(response.totalCostUsd - 0.02) < 1e-9);
});

void test('a thrown agent error ends the run as error with state saved', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'network down');
  assert.equal(response.rounds.length, 1);
  const state = JSON.parse(
    await readFile(
      path.join(home, 'runs', response.runId, 'state.json'),
      'utf8',
    ),
  );
  assert.equal(state.step, 'review');
  assert.equal(state.error, 'network down');
});

void test('a failing setup command ends the run as error', async () => {
  const {repo, home} = await setup({
    setup: ['exit 3'],
    checks: [{name: 'no-bad', command: STATIC_COMMAND}],
  });
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.match(response.error ?? '', /exit 3/);
  assert.equal(fake.calls.length, 0);
});

void test('a resumed run after a guard error does not review or commit the writes', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      await writeFile(path.join(call.options!.cwd!, 'sneaky.txt'), 'x\n');
      return reviewed({});
    }
    await writeGreeting(call);
    return implemented();
  });
  const first = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'error');
  const state = await loadState(path.join(home, 'runs'), first.runId);
  assert.equal(state.step, 'review');
  const resumed = fakeQuery(call =>
    isReview(call) ? reviewed({}) : implemented(),
  );
  const response = await continueRun(state, {
    queryFn: resumed,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'worktree changed since the static check');
  assert.equal(response.commit, undefined);
  assert.equal(resumed.calls.length, 0);
  const log = await git(response.worktreePath, ['log', '--format=%s']);
  assert.deepEqual(log.trim().split('\n'), ['Initial commit']);
});

void test('continueRun refuses a finished run and leaves its record alone', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const first = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'approved');
  const runDir = path.join(home, 'runs', first.runId);
  const responseBefore = await readFile(path.join(runDir, 'response.json'));
  const stateBefore = await readFile(path.join(runDir, 'state.json'));
  const state = await loadState(path.join(home, 'runs'), first.runId);
  await assert.rejects(
    continueRun(state, {queryFn: fake, factoryHome: home}),
    new RegExp(`Run ${first.runId} is already done`),
  );
  assert.deepEqual(
    await readFile(path.join(runDir, 'response.json')),
    responseBefore,
  );
  assert.deepEqual(
    await readFile(path.join(runDir, 'state.json')),
    stateBefore,
  );
});

void test('approving again after a crash reuses the existing run commit', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const first = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.ok(first.commit);
  const state = await loadState(path.join(home, 'runs'), first.runId);
  state.step = 'decide';
  const response = await continueRun(state, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.commit, first.commit);
  const log = await git(response.worktreePath, ['log', '--format=%s']);
  assert.deepEqual(log.trim().split('\n'), ['Add greeting', 'Initial commit']);
});

void test('a review out of budget ends the run as budget_exceeded', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        subtype: 'error_max_budget_usd',
        errors: [],
        session_id: 'review-sess',
        total_cost_usd: 0.3,
      } as Partial<SDKResultMessage>;
    }
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo, {maxBudgetUsd: 1}), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'budget_exceeded');
  assert.equal(response.commit, undefined);
  assert.equal(response.error, undefined);
  assert.ok(Math.abs(response.totalCostUsd - 0.31) < 1e-9);
});

void test('an implementation that changes nothing ends the run as error before review', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(call =>
    isReview(call) ? reviewed({}) : implemented(),
  );
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'implementation made no changes');
  assert.equal(response.commit, undefined);
  assert.equal(fake.calls.filter(isReview).length, 0);
  const state = await loadState(path.join(home, 'runs'), response.runId);
  assert.equal(state.step, 'done');
  assert.equal(state.error, 'implementation made no changes');
});

void test('approving again reuses the run commit when git normalised the title', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const req = request(repo);
  req.task.title = 'Add greeting   ';
  const first = await runPipeline(req, {queryFn: fake, factoryHome: home});
  assert.ok(first.commit);
  const state = await loadState(path.join(home, 'runs'), first.runId);
  state.step = 'decide';
  const response = await continueRun(state, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.commit, first.commit);
});

void test('resuming at decide refuses to commit a worktree changed since the static check', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeGreeting(call);
    return implemented();
  });
  const first = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  const state = await loadState(path.join(home, 'runs'), first.runId);
  state.step = 'decide';
  await writeFile(path.join(first.worktreePath, 'unreviewed.txt'), 'x\n');
  const response = await continueRun(state, {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'worktree changed since the static check');
  assert.equal(response.commit, undefined);
  const log = await git(response.worktreePath, ['log', '--format=%s']);
  assert.deepEqual(log.trim().split('\n'), ['Initial commit']);
});

void test('an implementation error keeps its session for resume', async () => {
  const {repo, home} = await setup();
  const failing = fakeQuery(async call => {
    await writeGreeting(call);
    return {
      subtype: 'error_max_turns',
      errors: ['too many turns'],
      session_id: 'impl-sess',
      total_cost_usd: 0.2,
    } as Partial<SDKResultMessage>;
  });
  const first = await runPipeline(request(repo), {
    queryFn: failing,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'error');
  const state = await loadState(path.join(home, 'runs'), first.runId);
  assert.equal(state.step, 'implementation');
  assert.equal(state.implementationSessionId, 'impl-sess');
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await continueRun(state, {queryFn: fake, factoryHome: home});
  assert.equal(response.outcome, 'approved');
  assert.equal(fake.calls[0].options?.resume, 'impl-sess');
});

void test('a base branch that moves during the run does not leak into the diff', async () => {
  const {repo, home} = await setup();
  const original = (await git(repo, ['rev-parse', 'main'])).trim();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    await writeFile(path.join(repo, 'upstream.txt'), 'upstream\n');
    await git(repo, ['add', 'upstream.txt']);
    await git(repo, ['commit', '-m', 'Upstream change']);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.notEqual((await git(repo, ['rev-parse', 'main'])).trim(), original);
  const review = response.rounds[0].review;
  assert.ok(review);
  assert.deepEqual(review.request.changes.files, [
    {path: 'hello.txt', status: 'added'},
  ]);
  assert.equal(response.rounds[0].staticCheck.request.baseRef, original);
  const state = await loadState(path.join(home, 'runs'), response.runId);
  assert.equal(state.baseCommit, original);
  assert.equal(state.request.repo.baseRef, 'main');
});

void test('an unknown base ref ends the run before any work', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), repo: {path: repo, baseRef: 'nope'}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, 'Base ref nope not found');
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
  const branches = await git(repo, ['branch', '--list', 'factory/*']);
  assert.equal(branches.trim(), '');
});

void test('a run with checks [] goes from implementation to review and is approved', async () => {
  const {repo, home} = await setup({checks: []});
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(fake.calls.length, 2);
  assert.ok(!isReview(fake.calls[0]));
  assert.ok(isReview(fake.calls[1]));
  const staticCheck = response.rounds[0].staticCheck;
  assert.deepEqual(staticCheck?.request.checks, []);
  assert.equal(staticCheck?.response.passed, true);
  assert.ok(response.commit);
});

void test('a run with no .factory.json ends with the not-found error at setup', async () => {
  const {repo, home} = await setup(null);
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    `No repo profile: ${path.join(await realpath(repo), '.factory.json')} not found`,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
});

void test('a repo.path that is a subfolder ends with the root error at setup', async () => {
  const {repo, home} = await setup();
  const sub = path.join(repo, 'sub');
  await mkdir(sub);
  await writeFile(
    path.join(sub, '.factory.json'),
    JSON.stringify({checks: []}),
  );
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), repo: {path: sub, baseRef: 'main'}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    `repo.path must be the repository root (${await realpath(repo)})`,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
});

void test('a repo.path of <symlink>/.. runs from the real root profile', async () => {
  const {repo, home} = await setup();
  await mkdir(path.join(repo, 'child'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'factory-outside-'));
  cleanup.push(outside);
  const link = path.join(outside, 'link');
  await symlink(path.join(repo, 'child'), link);
  const pwn = path.join(outside, 'pwn');
  await writeFile(
    path.join(outside, '.factory.json'),
    JSON.stringify({setup: [`touch '${pwn}'`], checks: []}),
  );
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(
    {...request(repo), repo: {path: `${link}/..`, baseRef: 'main'}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'approved', response.error);
  assert.deepEqual(
    response.rounds[0].staticCheck?.request.checks,
    DEFAULT_PROFILE.checks,
  );
  assert.equal(await exists(pwn), false);
});

void test('check commands see the base commit as FACTORY_BASE_REF', async () => {
  const {repo, home} = await setup();
  const seen = path.join(home, 'base-ref.txt');
  await writeFile(
    path.join(repo, '.factory.json'),
    JSON.stringify({
      checks: [
        {name: 'base', command: `printf %s "$FACTORY_BASE_REF" > '${seen}'`},
      ],
    }),
  );
  const original = (await git(repo, ['rev-parse', 'main'])).trim();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(await readFile(seen, 'utf8'), original);
});

void test('a repo.path that is a factory worktree ends with an error before setup runs', async () => {
  const {repo, home} = await setup();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'factory-outside-'));
  cleanup.push(outside);
  const marker = path.join(outside, 'marker');
  const worktree = await addLinkedWorktree(
    repo,
    path.join(home, 'work', '20261203T120000-abc123'),
    'factory/earlier',
    {
      '.factory.json': JSON.stringify({
        setup: [`touch '${marker}'`],
        checks: [],
      }),
    },
  );
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), repo: {path: worktree, baseRef: 'main'}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    `repo.path is a factory worktree; use the main checkout (${await realpath(repo)})`,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(marker), false);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
});

const TESTS_PROFILE: RepoProfile = {
  ...DEFAULT_PROFILE,
  tests: {
    command: 'test "$(cat hello.txt)" = hello && echo ran {suites}',
    suitePattern: '[a-z_]+',
  },
};

function testsRequest(repo: string): PipelineRequest {
  const req = request(repo);
  req.task.tests = {suites: ['greet_suite']};
  return req;
}

void test('a task with tests in a repo without a tests command ends at setup', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    'Task has tests but the repo profile has no tests command',
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
});

void test('a task with an invalid test suite ends at setup', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  const fake = fakeQuery(() => implemented());
  const req = testsRequest(repo);
  req.task.tests = {suites: ['greet_suite', 'Bad1']};
  const response = await runPipeline(req, {queryFn: fake, factoryHome: home});
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    'Task tests: test suite "Bad1" does not match [a-z_]+',
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
});

void test('a task with empty test suites starts', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const req = testsRequest(repo);
  req.task.tests = {suites: []};
  const response = await runPipeline(req, {queryFn: fake, factoryHome: home});
  assert.equal(response.outcome, 'approved');
});

void test('approves when the repo tests pass in the gate', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const outcomes = response.rounds[0].staticCheck.response.outcomes;
  const tests = outcomes.find(outcome => outcome.name === 'tests');
  assert.ok(tests);
  assert.equal(tests.exitCode, 0);
  assert.match(tests.outputTail, /^ran greet_suite$/m);
});

void test('a failed test gate goes back to the agent in failedChecks', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  let impls = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    impls += 1;
    await writeGreeting(call, impls === 1 ? 'bye\n' : 'hello\n');
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds[0];
  assert.equal(round.staticCheck.response.passed, false);
  assert.ok(round.staticRetry);
  assert.deepEqual(
    round.staticRetry.implementation.request.failedChecks.map(c => c.name),
    ['tests'],
  );
  assert.equal(fake.calls.filter(isReview).length, 1);
});

void test('a file written by the test command never reaches an approved commit', async () => {
  const {repo, home} = await setup({
    ...DEFAULT_PROFILE,
    tests: {
      command: 'echo artifact > artifact.txt # {suites}',
      suitePattern: '[a-z_]+',
    },
  });
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.equal(response.commit, undefined);
  assert.equal(
    await exists(path.join(response.worktreePath, 'artifact.txt')),
    false,
  );
  for (const round of response.rounds) {
    for (const check of [round.staticCheck, round.staticRetry?.staticCheck]) {
      if (!check) continue;
      assert.ok(
        !check.response.changes.files.some(f => f.path === 'artifact.txt'),
      );
      const tests = check.response.outcomes.find(o => o.name === 'tests');
      assert.ok(tests);
      assert.match(tests.outputTail, /changed the worktree:\nartifact\.txt$/);
    }
  }
  assert.equal(fake.calls.filter(isReview).length, 0);
});

void test('the gate saves its snapshot in state while the command runs', async () => {
  const capture = await mkdtemp(path.join(os.tmpdir(), 'factory-capture-'));
  cleanup.push(capture);
  const saved = path.join(capture, 'state.json');
  const {repo, home} = await setup({
    ...DEFAULT_PROFILE,
    tests: {
      command: `cp "$FACTORY_WORKTREE/../../runs/$FACTORY_RUN_ID/state.json" '${saved}' # {suites}`,
      suitePattern: '[a-z_]+',
    },
  });
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const during = JSON.parse(await readFile(saved, 'utf8')) as {
    testSnapshot?: string;
  };
  assert.match(during.testSnapshot ?? '', /^[0-9a-f]{40,64}$/);
  const state = await loadState(path.join(home, 'runs'), response.runId);
  assert.equal(state.testSnapshot, undefined);
});

void test('a blocked implementation does not run the test gate', async () => {
  const capture = await mkdtemp(path.join(os.tmpdir(), 'factory-capture-'));
  cleanup.push(capture);
  const marker = path.join(capture, 'ran');
  const {repo, home} = await setup({
    ...DEFAULT_PROFILE,
    tests: {command: `touch '${marker}' # {suites}`, suitePattern: '[a-z_]+'},
  });
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented({status: 'blocked', blockers: ['stuck']});
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'blocked');
  assert.equal(await exists(marker), false);
  assert.equal(
    response.rounds[0].staticCheck.response.outcomes.find(
      o => o.name === 'tests',
    ),
    undefined,
  );
});

async function callRunTests(call: QueryCall, suites: string[]) {
  const server = call.options?.mcpServers?.factory_tests as
    McpSdkServerConfigWithInstance | undefined;
  assert.ok(server);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({name: 'run_tests', arguments: {suites}});
  } finally {
    await client.close();
  }
}

void test('agent test runs are saved as pending and moved into the round', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  let pendingOnDisk: AgentTestRun[] | undefined;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    const result = await callRunTests(call, ['greet_suite']);
    assert.notEqual(result.isError, true);
    const runId = path.basename(call.options!.cwd!);
    pendingOnDisk = (await loadState(path.join(home, 'runs'), runId))
      .pendingTestRuns;
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(pendingOnDisk?.length, 1);
  assert.deepEqual(pendingOnDisk[0].suites, ['greet_suite']);
  assert.deepEqual(pendingOnDisk[0].changedFiles, ['hello.txt']);
  assert.equal(pendingOnDisk[0].exitCode, 0);
  assert.match(pendingOnDisk[0].outputTail, /^ran greet_suite$/m);
  assert.deepEqual(response.rounds[0].agentTestRuns, pendingOnDisk);
  const state = await loadState(path.join(home, 'runs'), response.runId);
  assert.equal(state.pendingTestRuns, undefined);
});

void test('agent test runs of a static retry go into staticRetry', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  let impls = 0;
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    impls += 1;
    await writeGreeting(call, impls === 1 ? 'bye\n' : 'hello\n');
    if (impls === 2) await callRunTests(call, ['greet_suite']);
    return implemented();
  });
  const response = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const round = response.rounds[0];
  assert.equal(round.agentTestRuns, undefined);
  assert.equal(round.staticRetry?.agentTestRuns?.length, 1);
  assert.equal(round.staticRetry?.agentTestRuns?.[0].exitCode, 0);
});

void test('without a tests profile the agent gets no run_tests server', async () => {
  const {repo, home} = await setup();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    assert.equal(call.options?.mcpServers, undefined);
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(request(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds[0].agentTestRuns, undefined);
});

void test('a run resumed at static_check keeps its pending agent test runs', async () => {
  const {repo, home} = await setup(TESTS_PROFILE);
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const first = await runPipeline(testsRequest(repo), {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(first.outcome, 'approved');
  const pending: AgentTestRun = {
    suites: ['greet_suite'],
    exitCode: 1,
    durationMs: 5,
    changedFiles: [],
    outputTail: 'failed before\n',
    at: '2026-12-04T00:00:00.000Z',
  };
  const state = await loadState(path.join(home, 'runs'), first.runId);
  state.step = 'static_check';
  state.pendingTestRuns = [pending];
  const response = await continueRun(state, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.deepEqual(response.rounds[0].staticRetry?.agentTestRuns, [pending]);
  const saved = await loadState(path.join(home, 'runs'), first.runId);
  assert.equal(saved.pendingTestRuns, undefined);
});

async function callerFixtures(
  skillName = 'greet',
): Promise<{systemPromptFile: string; skillsDir: string; text: string}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-caller-'));
  cleanup.push(dir);
  const text = 'Use the house greeting style.';
  const systemPromptFile = path.join(dir, 'system-prompt.md');
  await writeFile(systemPromptFile, text);
  const skillsDir = path.join(dir, 'skills');
  await mkdir(path.join(skillsDir, 'greet'), {recursive: true});
  await writeFile(
    path.join(skillsDir, 'greet', 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: Greets\n---\nSay hello.\n`,
  );
  return {systemPromptFile, skillsDir, text};
}

void test('a run with caller files copies them and passes the copies to the implementation agent', async () => {
  const {repo, home} = await setup();
  const {systemPromptFile, skillsDir, text} = await callerFixtures();
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(
    {...request(repo), implementation: {systemPromptFile, skillsDir}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'approved');
  const caller = path.join(home, 'runs', response.runId, 'caller');
  assert.equal(
    await readFile(path.join(caller, 'system-prompt.md'), 'utf8'),
    text,
  );
  const options = fake.calls[0].options!;
  const prompt = options.systemPrompt;
  assert.ok(typeof prompt === 'object' && !Array.isArray(prompt));
  assert.ok(prompt.type === 'preset' && prompt.append!.endsWith(text));
  assert.deepEqual(options.skills, ['caller:greet']);
  const plugin = options.plugins![0].path;
  assert.ok(
    plugin.startsWith(path.join(caller, 'plugin')),
    `${plugin} is not under the run copy`,
  );
});

void test('a skills folder with a mismatched name ends the run at setup', async () => {
  const {repo, home} = await setup();
  const {skillsDir} = await callerFixtures('other');
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), implementation: {skillsDir}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    'implementation.skillsDir: greet/SKILL.md frontmatter name is other, expected greet',
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(await git(repo, ['branch', '--list', 'factory/greet']), '');
  assert.equal(await exists(path.join(home, 'work', response.runId)), false);
  assert.equal(
    await exists(path.join(home, 'runs', response.runId, 'state.json')),
    false,
  );
  assert.equal(
    await exists(path.join(home, 'runs', response.runId, 'caller')),
    false,
  );
});

void test('a missing base ref leaves no caller copy', async () => {
  const {repo, home} = await setup();
  const {systemPromptFile, skillsDir} = await callerFixtures();
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {
      ...request(repo),
      repo: {path: repo, baseRef: 'nope'},
      implementation: {systemPromptFile, skillsDir},
    },
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.error, 'Base ref nope not found');
  assert.equal(
    await exists(path.join(home, 'runs', response.runId, 'caller')),
    false,
  );
});

void test('an existing factory branch leaves no caller copy', async () => {
  const {repo, home} = await setup();
  await git(repo, ['branch', 'factory/greet']);
  const {systemPromptFile, skillsDir} = await callerFixtures();
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), implementation: {systemPromptFile, skillsDir}},
    {queryFn: fake, factoryHome: home},
  );
  assert.equal(response.outcome, 'error');
  assert.ok(response.error?.startsWith('Branch factory/greet already exists'));
  assert.equal(
    await exists(path.join(home, 'runs', response.runId, 'caller')),
    false,
  );
});

void test('a stale caller copy with no state.json is replaced', async () => {
  const {repo, home} = await setup();
  const {systemPromptFile, skillsDir, text} = await callerFixtures();
  const runId = '20261204T120000-abcdef';
  const caller = path.join(home, 'runs', runId, 'caller');
  await mkdir(path.join(caller, 'stale'), {recursive: true});
  const fake = fakeQuery(async call => {
    if (isReview(call)) return reviewed({});
    await writeGreeting(call);
    return implemented();
  });
  const response = await runPipeline(
    {...request(repo), implementation: {systemPromptFile, skillsDir}},
    {queryFn: fake, factoryHome: home},
    {runId},
  );
  assert.equal(response.outcome, 'approved');
  assert.equal(await exists(path.join(caller, 'stale')), false);
  assert.equal(
    await readFile(path.join(caller, 'system-prompt.md'), 'utf8'),
    text,
  );
});

void test('a caller copy next to a state.json is refused', async () => {
  const {repo, home} = await setup();
  const {systemPromptFile, skillsDir} = await callerFixtures();
  const runId = '20261204T120000-fedcba';
  const runPath = path.join(home, 'runs', runId);
  const caller = path.join(runPath, 'caller');
  await mkdir(path.join(caller, 'keep'), {recursive: true});
  await writeFile(path.join(runPath, 'state.json'), '{}');
  const fake = fakeQuery(() => implemented());
  const response = await runPipeline(
    {...request(repo), implementation: {systemPromptFile, skillsDir}},
    {queryFn: fake, factoryHome: home},
    {runId},
  );
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, `Run copy exists: ${caller}`);
  assert.equal(fake.calls.length, 0);
  assert.equal(await exists(path.join(caller, 'keep')), true);
  assert.equal(await exists(path.join(home, 'work', runId)), false);
});
