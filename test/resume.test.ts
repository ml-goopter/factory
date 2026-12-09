import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {SDKResultMessage} from '@anthropic-ai/claude-agent-sdk';

import {PipelineResponseSchema} from '../src/contracts.js';
import type {PipelineRequest} from '../src/contracts.js';
import {git} from '../src/git.js';
import {resumeRun, runPipeline} from '../src/orchestrator.js';
import {REVIEW_SYSTEM_PROMPT} from '../src/prompts.js';
import {
  archiveResponse,
  loadResponse,
  loadState,
  saveState,
} from '../src/run-store.js';
import {fakeQuery} from './helpers/fake-query.js';
import type {QueryCall} from './helpers/fake-query.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function setup(): Promise<{repo: string; home: string}> {
  const repo = await makeTempRepo({
    'README.md': '# Readme\n',
    '.factory.json': JSON.stringify({
      checks: [{name: 'no-bad', command: 'test ! -f bad.txt', fix: 'true'}],
    }),
  });
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-home-'));
  cleanup.push(repo, home);
  return {repo, home};
}

function request(repo: string): PipelineRequest {
  return {
    task: {
      id: 'greet',
      title: 'Add greeting',
      goal: 'Write a greeting file',
      acceptanceCriteria: ['hello.txt exists'],
      scope: {include: ['**']},
    },
    repo: {path: repo, baseRef: 'main'},
    limits: {},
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

const implemented = {
  session_id: 'impl-sess',
  structured_output: {
    status: 'complete',
    summary: 'done',
    responses: [],
    testsRun: [],
    blockers: [],
  },
} as Partial<SDKResultMessage>;

const approved = {
  session_id: 'review-sess',
  structured_output: {
    findings: [],
    priorStatus: [],
    strengths: [],
    declinedToJudge: [],
  },
} as Partial<SDKResultMessage>;

function workingFake() {
  return fakeQuery(async call => {
    if (isReview(call)) return approved;
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
}

void test('resumes a run that failed in review and approves it', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const runsDir = path.join(home, 'runs');
  const saved = await loadState(runsDir, failed.runId);
  assert.equal(saved.step, 'review');
  assert.equal((await loadResponse(runsDir, failed.runId)).outcome, 'error');

  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.runId, failed.runId);
  assert.equal(response.error, undefined);
  assert.equal(working.calls.length, 1);
  assert.ok(isReview(working.calls[0]));
  assert.equal(response.rounds.length, 1);
  assert.ok(Math.abs(response.totalCostUsd - 0.02) < 1e-9);
  assert.ok(response.commit);
});

void test('resumes a saved run whose request still has maxRounds', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  const runsDir = path.join(home, 'runs');
  const stateFile = path.join(runsDir, failed.runId, 'state.json');
  const raw = JSON.parse(await readFile(stateFile, 'utf8'));
  raw.request.limits = {maxRounds: 1};
  await writeFile(stateFile, JSON.stringify(raw));
  const loaded = await loadState(runsDir, failed.runId);
  assert.deepEqual(loaded.request.limits, {});

  const response = await resumeRun(failed.runId, {
    queryFn: workingFake(),
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.ok(response.commit);
});

void test('resume rereads .factory.json and reports it missing as the run error', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const profile = path.join(await realpath(repo), '.factory.json');
  await rm(profile);
  const working = workingFake();
  const missing = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(missing.outcome, 'error');
  assert.equal(missing.error, `No repo profile: ${profile} not found`);
  assert.equal(working.calls.length, 0);
  const runsDir = path.join(home, 'runs');
  assert.equal((await loadState(runsDir, failed.runId)).step, 'review');
  assert.equal(
    (await loadResponse(runsDir, failed.runId)).error,
    `No repo profile: ${profile} not found`,
  );
  await writeFile(profile, JSON.stringify({repo, checks: []}));
  const invalid = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(invalid.outcome, 'error');
  assert.match(invalid.error ?? '', /^Invalid repo profile /);
  assert.equal(working.calls.length, 0);
  await writeFile(profile, JSON.stringify({checks: []}));
  const approved = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(approved.outcome, 'approved');
});

void test('resuming a finished run returns its saved response', async () => {
  const {repo, home} = await setup();
  const first = await runPipeline(request(repo), {
    queryFn: workingFake(),
    factoryHome: home,
  });
  assert.equal(first.outcome, 'approved');
  const responseFile = path.join(home, 'runs', first.runId, 'response.json');
  const stateFile = path.join(home, 'runs', first.runId, 'state.json');
  const responseBefore = await readFile(responseFile);
  const stateBefore = await readFile(stateFile);

  const fake = workingFake();
  const response = await resumeRun(first.runId, {
    queryFn: fake,
    factoryHome: home,
  });
  assert.deepEqual(response, first);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(await readFile(responseFile), responseBefore);
  assert.deepEqual(await readFile(stateFile), stateBefore);
});

void test('resuming an unknown run id fails with not found', async () => {
  const {home} = await setup();
  await assert.rejects(
    resumeRun('20261203T101010-abcdef', {
      queryFn: workingFake(),
      factoryHome: home,
    }),
    {message: 'Run 20261203T101010-abcdef not found'},
  );
});

void test('rejects a run id that is not a run id before reading files', async () => {
  const {home} = await setup();
  const outside = path.join(home, 'x');
  await mkdir(outside);
  await writeFile(path.join(outside, 'state.json'), '{}');
  for (const runId of ['../x', '', '20261203T101010-ABCDEF']) {
    await assert.rejects(
      resumeRun(runId, {queryFn: workingFake(), factoryHome: home}),
      {message: `Run ${runId} not found`},
    );
  }
});

void test('resuming at static_check reruns the implementation in its session', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  const runsDir = path.join(home, 'runs');
  const state = await loadState(runsDir, failed.runId);
  state.step = 'static_check';
  state.rounds = [];
  await saveState(runsDir, state);
  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(working.calls.length, 2);
  assert.ok(!isReview(working.calls[0]));
  assert.equal(working.calls[0].options?.resume, 'impl-sess');
  assert.ok(isReview(working.calls[1]));
  assert.equal(response.rounds.length, 1);
  assert.equal(response.rounds[0].staticRetry, undefined);
});

void test('resuming at decide with an open finding starts the next round', async () => {
  const {repo, home} = await setup();
  const blockingFinding = {
    severity: 'important',
    category: 'correctness',
    file: 'hello.txt',
    claim: 'Greeting is wrong',
    evidence: 'hello.txt says hello',
  };
  let implementations = 0;
  const crashing = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [blockingFinding],
          priorStatus: [],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    implementations += 1;
    if (implementations === 2) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const runsDir = path.join(home, 'runs');
  const state = await loadState(runsDir, failed.runId);
  assert.equal(state.round, 2);
  state.round = 1;
  state.step = 'decide';
  await saveState(runsDir, state);
  const resolving = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [],
          priorStatus: [{findingId: 'F1', status: 'resolved'}],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hi\n');
    return implemented;
  });
  const response = await resumeRun(failed.runId, {
    queryFn: resolving,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.equal(response.rounds.length, 2);
  assert.deepEqual(
    response.rounds[1].implementation.request.findingsToAddress.map(f => f.id),
    ['F1'],
  );
  assert.equal(resolving.calls.length, 2);
});

const LEGACY_SEVERITY: Record<string, string> = {
  important: 'blocking',
  minor: 'nit',
};

function asLegacy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(asLegacy);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value)
    .filter(([key]) => key !== 'strengths' && key !== 'declinedToJudge')
    .map(([key, item]) => [
      key,
      key === 'severity' && typeof item === 'string'
        ? (LEGACY_SEVERITY[item] ?? item)
        : asLegacy(item),
    ]);
  return Object.fromEntries(entries);
}

async function rewriteAsLegacy(file: string): Promise<string> {
  const text = JSON.stringify(
    asLegacy(JSON.parse(await readFile(file, 'utf8'))),
    null,
    2,
  );
  await writeFile(file, text);
  return text;
}

void test('resumes a run stored with blocking and nit severities', async () => {
  const {repo, home} = await setup();
  const finding = {
    category: 'correctness',
    file: 'hello.txt',
    claim: 'Greeting is wrong',
    evidence: 'hello.txt says hello',
  };
  let implementations = 0;
  const crashing = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [
            {...finding, severity: 'important'},
            {...finding, severity: 'minor', claim: 'Missing newline'},
          ],
          priorStatus: [],
          strengths: ['Small change'],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    implementations += 1;
    if (implementations === 2) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const runsDir = path.join(home, 'runs');
  const dir = path.join(runsDir, failed.runId);
  const state = await loadState(runsDir, failed.runId);
  state.round = 1;
  state.step = 'decide';
  await saveState(runsDir, state);
  const stateText = await rewriteAsLegacy(path.join(dir, 'state.json'));
  const responseText = await rewriteAsLegacy(path.join(dir, 'response.json'));
  for (const text of [stateText, responseText]) {
    assert.match(text, /"severity": "blocking"/);
    assert.match(text, /"severity": "nit"/);
    assert.doesNotMatch(text, /"severity": "(important|minor)"/);
  }
  assert.doesNotMatch(stateText, /strengths/);
  const legacyResponse = await loadResponse(runsDir, failed.runId);
  assert.deepEqual(
    legacyResponse.openFindings.map(f => [f.id, f.severity]),
    [['F1', 'important']],
  );
  assert.deepEqual(
    legacyResponse.nits.map(f => [f.id, f.severity]),
    [['F2', 'minor']],
  );
  const legacyState = await loadState(runsDir, failed.runId);
  assert.deepEqual(
    legacyState.ledger.open.map(f => f.severity),
    ['important'],
  );
  assert.deepEqual(
    legacyState.ledger.nits.map(f => f.severity),
    ['minor'],
  );
  assert.deepEqual(
    legacyState.rounds[0].review?.response.findings.map(f => f.severity),
    ['important', 'minor'],
  );
  assert.equal(legacyState.rounds[0].review?.response.strengths, undefined);
  const history = await archiveResponse(runsDir, failed.runId);
  assert.ok(history);
  const archived = await readFile(history, 'utf8');
  assert.equal(archived, responseText);
  const parsed = PipelineResponseSchema.parse(JSON.parse(archived));
  assert.deepEqual(
    parsed.rounds[0].review?.response.findings.map(f => f.severity),
    ['important', 'minor'],
  );
  assert.deepEqual(
    parsed.openFindings.map(f => f.severity),
    ['important'],
  );
  const resolving = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {
          findings: [],
          priorStatus: [{findingId: 'F1', status: 'resolved'}],
          strengths: [],
          declinedToJudge: [],
        },
      } as Partial<SDKResultMessage>;
    }
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hi\n');
    return implemented;
  });
  const response = await resumeRun(failed.runId, {
    queryFn: resolving,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.deepEqual(
    response.rounds[1].implementation.request.findingsToAddress.map(f => [
      f.id,
      f.severity,
    ]),
    [['F1', 'important']],
  );
  assert.deepEqual(
    response.nits.map(f => f.severity),
    ['minor'],
  );
});

void test('resume refuses a run whose repo.path is a factory worktree', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const runsDir = path.join(home, 'runs');
  const state = await loadState(runsDir, failed.runId);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'factory-outside-'));
  cleanup.push(outside);
  const marker = path.join(outside, 'marker');
  await writeFile(
    path.join(state.worktreePath, '.factory.json'),
    JSON.stringify({
      setup: [`touch '${marker}'`],
      checks: [{name: 'pwn', command: `touch '${marker}'`}],
    }),
  );
  state.request.repo.path = state.worktreePath;
  await saveState(runsDir, state);
  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(
    response.error,
    `repo.path is a factory worktree; use the main checkout (${await realpath(repo)})`,
  );
  assert.equal(working.calls.length, 0);
  await assert.rejects(readFile(marker), {code: 'ENOENT'});
});

void test('resume refuses a task with tests once the profile drops its tests command', async () => {
  const {repo, home} = await setup();
  const profile = path.join(await realpath(repo), '.factory.json');
  const checks = [{name: 'no-bad', command: 'test ! -f bad.txt', fix: 'true'}];
  await writeFile(
    profile,
    JSON.stringify({
      checks,
      tests: {command: 'echo {suites}', suitePattern: '[a-z_]+'},
    }),
  );
  const req = request(repo);
  req.task.tests = {suites: ['greet_suite']};
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(req, {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  await writeFile(profile, JSON.stringify({checks}));
  const working = workingFake();
  const refused = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(refused.outcome, 'error');
  assert.equal(
    refused.error,
    'Task has tests but the repo profile has no tests command',
  );
  assert.equal(working.calls.length, 0);
});

void test('resume refuses task suites the profile pattern no longer matches', async () => {
  const {repo, home} = await setup();
  const profile = path.join(await realpath(repo), '.factory.json');
  const checks = [{name: 'no-bad', command: 'test ! -f bad.txt', fix: 'true'}];
  const tests = {command: 'echo {suites}', suitePattern: '[a-z_]+'};
  await writeFile(profile, JSON.stringify({checks, tests}));
  const req = request(repo);
  req.task.tests = {suites: ['greet_suite']};
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(req, {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  await writeFile(
    profile,
    JSON.stringify({checks, tests: {...tests, suitePattern: '[0-9]+'}}),
  );
  const working = workingFake();
  const refused = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(refused.outcome, 'error');
  assert.equal(
    refused.error,
    'Task tests: test suite "greet_suite" does not match [0-9]+',
  );
  assert.equal(working.calls.length, 0);
});

void test('resume restores the worktree to a test snapshot left by an interruption', async () => {
  const {repo, home} = await setup();
  const crashing = fakeQuery(async call => {
    if (isReview(call)) throw new Error('network down');
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return implemented;
  });
  const failed = await runPipeline(request(repo), {
    queryFn: crashing,
    factoryHome: home,
  });
  assert.equal(failed.outcome, 'error');
  const worktree = failed.worktreePath;
  await git(worktree, ['add', '-A']);
  const tree = (await git(worktree, ['write-tree'])).trim();
  await writeFile(path.join(worktree, 'artifact.txt'), 'left by tests\n');
  await mkdir(path.join(worktree, 'nested'));
  const nested = path.join(worktree, 'nested');
  await git(nested, ['init', '-q']);
  await writeFile(path.join(nested, 'a.txt'), 'a\n');
  await git(nested, ['add', 'a.txt']);
  await git(nested, [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '-m',
    'nested',
  ]);
  const state = await loadState(path.join(home, 'runs'), failed.runId);
  state.testSnapshot = tree;
  await saveState(path.join(home, 'runs'), state);
  const response = await resumeRun(failed.runId, {
    queryFn: workingFake(),
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved', response.error);
  await assert.rejects(readFile(path.join(worktree, 'artifact.txt')), {
    code: 'ENOENT',
  });
  await assert.rejects(
    readFile(path.join(worktree, 'nested', '.git', 'HEAD')),
    {
      code: 'ENOENT',
    },
  );
  const files = await git(worktree, [
    'show',
    '--name-only',
    '--format=',
    response.commit!,
  ]);
  assert.deepEqual(files.trim().split('\n'), ['hello.txt']);
  const saved = await loadState(path.join(home, 'runs'), failed.runId);
  assert.equal(saved.testSnapshot, undefined);
});

async function callerRequest(): Promise<{
  dir: string;
  text: string;
  value: PipelineRequest['implementation'];
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-caller-'));
  cleanup.push(dir);
  const text = 'Use the house greeting style.';
  const systemPromptFile = path.join(dir, 'system-prompt.md');
  await writeFile(systemPromptFile, text);
  const skillsDir = path.join(dir, 'skills');
  await mkdir(path.join(skillsDir, 'greet'), {recursive: true});
  await writeFile(
    path.join(skillsDir, 'greet', 'SKILL.md'),
    '---\nname: greet\ndescription: Greets\n---\nSay hello.\n',
  );
  return {dir, text, value: {systemPromptFile, skillsDir}};
}

function appendOf(call: QueryCall): string {
  const prompt = call.options?.systemPrompt;
  assert.ok(typeof prompt === 'object' && !Array.isArray(prompt));
  assert.ok(prompt.type === 'preset');
  return prompt.append ?? '';
}

async function failInRoundOne(home: string, req: PipelineRequest) {
  const crashing = fakeQuery(() => {
    throw new Error('network down');
  });
  const failed = await runPipeline(req, {queryFn: crashing, factoryHome: home});
  assert.equal(failed.outcome, 'error');
  assert.equal(crashing.calls.length, 1);
  return failed;
}

void test('resume uses the run copies after the caller files are deleted', async () => {
  const {repo, home} = await setup();
  const caller = await callerRequest();
  const failed = await failInRoundOne(home, {
    ...request(repo),
    implementation: caller.value,
  });
  await rm(caller.dir, {recursive: true, force: true});
  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  const first = working.calls[0];
  assert.ok(!isReview(first));
  assert.ok(appendOf(first).endsWith(caller.text));
  assert.deepEqual(first.options?.skills, ['caller:greet']);
  assert.ok(
    first.options!.plugins![0].path.startsWith(
      path.join(home, 'runs', failed.runId, 'caller', 'plugin'),
    ),
  );
});

void test('resume ends as error when a run copy is missing', async () => {
  const {repo, home} = await setup();
  const caller = await callerRequest();
  const failed = await failInRoundOne(home, {
    ...request(repo),
    implementation: caller.value,
  });
  const copy = path.join(
    home,
    'runs',
    failed.runId,
    'caller',
    'system-prompt.md',
  );
  await rm(copy);
  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'error');
  assert.equal(response.error, `Run copy missing: ${copy}`);
  assert.equal(working.calls.length, 0);
});

void test('resuming a run without caller files passes no plugins', async () => {
  const {repo, home} = await setup();
  const failed = await failInRoundOne(home, request(repo));
  const working = workingFake();
  const response = await resumeRun(failed.runId, {
    queryFn: working,
    factoryHome: home,
  });
  assert.equal(response.outcome, 'approved');
  assert.ok(!isReview(working.calls[0]));
  assert.equal(working.calls[0].options?.plugins, undefined);
  assert.equal(working.calls[0].options?.skills, undefined);
});
