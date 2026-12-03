import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import type {SDKResultMessage} from '@anthropic-ai/claude-agent-sdk';

import {main} from '../src/cli.js';
import {PipelineResponseSchema} from '../src/contracts.js';
import {REVIEW_SYSTEM_PROMPT} from '../src/prompts.js';
import {fakeQuery} from './helpers/fake-query.js';
import type {QueryCall} from './helpers/fake-query.js';
import {makeTempRepo} from './helpers/temp-repo.js';

const USAGE = 'Usage: factory run <requestFile> | factory resume <runId>';
const cleanup: string[] = [];

after(async () => {
  for (const dir of cleanup) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function makeHome(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-home-'));
  cleanup.push(home);
  await mkdir(path.join(home, 'repos'));
  return home;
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

function capture(): {out: string[]; stdout: (s: string) => void} {
  const out: string[] = [];
  return {out, stdout: s => out.push(s)};
}

const neverCalled = fakeQuery(() => {
  throw new Error('agent should not be called');
});

void test('prints usage and returns 2 without arguments', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main([], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

void test('prints usage and returns 2 for an unknown command', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['go', 'x'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), `${USAGE}\n`);
});

void test('runs a request file and prints the approved response', async () => {
  const repo = await makeTempRepo({'README.md': '# Readme\n'});
  cleanup.push(repo);
  const home = await makeHome();
  await writeFile(
    path.join(home, 'repos', 'target.json'),
    JSON.stringify({repo, checks: [{name: 'ok', command: 'true'}]}),
  );
  const requestFile = path.join(home, 'request.json');
  await writeFile(
    requestFile,
    JSON.stringify({
      task: {
        id: 'greet',
        title: 'Add greeting',
        goal: 'Write a greeting file',
        acceptanceCriteria: ['hello.txt exists'],
        scope: {include: ['**']},
      },
      repo: {path: repo, baseRef: 'main'},
      limits: {maxRounds: 1},
    }),
  );
  const queryFn = fakeQuery(async call => {
    if (isReview(call)) {
      return {
        session_id: 'review-sess',
        structured_output: {findings: [], priorStatus: []},
      } as Partial<SDKResultMessage>;
    }
    await writeFile(path.join(call.options!.cwd!, 'hello.txt'), 'hello\n');
    return {
      session_id: 'impl-sess',
      structured_output: {
        status: 'complete',
        summary: 'done',
        responses: [],
        testsRun: [],
        blockers: [],
      },
    } as Partial<SDKResultMessage>;
  });
  const {out, stdout} = capture();
  const code = await main(['run', requestFile], {
    queryFn,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 0);
  const response = PipelineResponseSchema.parse(JSON.parse(out.join('')));
  assert.equal(response.outcome, 'approved');
  assert.ok(response.commit);
});

void test('returns 1 for an invalid request file', async () => {
  const home = await makeHome();
  const requestFile = path.join(home, 'request.json');
  await writeFile(requestFile, JSON.stringify({task: {id: 'x'}}));
  const {out, stdout} = capture();
  const code = await main(['run', requestFile], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.match(out.join(''), /^Error: /);
  assert.equal(neverCalled.calls.length, 0);
});

void test('returns 1 and says not found when resuming an unknown run', async () => {
  const home = await makeHome();
  const {out, stdout} = capture();
  const code = await main(['resume', '20261203T120000-abcdef'], {
    queryFn: neverCalled,
    factoryHome: home,
    stdout,
  });
  assert.equal(code, 1);
  assert.match(out.join(''), /^Error: .*not found/);
});

void test('runs main when started through a symlink, as npm bin does', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-bin-'));
  cleanup.push(dir);
  const link = path.join(dir, 'factory');
  await symlink(fileURLToPath(new URL('../src/cli.js', import.meta.url)), link);
  const run = promisify(execFile);
  const result = await run(process.execPath, [link], {cwd: dir}).then(
    () => ({code: 0, stdout: ''}),
    (error: {code: number; stdout: string}) => error,
  );
  assert.equal(result.code, 2);
  assert.equal(result.stdout, `${USAGE}\n`);
});
