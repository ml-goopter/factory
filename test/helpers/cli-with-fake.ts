import {writeFile} from 'node:fs/promises';
import path from 'node:path';

import type {SDKResultMessage} from '@anthropic-ai/claude-agent-sdk';

import {main} from '../../src/cli.js';
import {REVIEW_SYSTEM_PROMPT} from '../../src/prompts.js';
import {fakeQuery} from './fake-query.js';
import type {QueryCall} from './fake-query.js';

function isReview(call: QueryCall): boolean {
  const prompt = call.options?.systemPrompt;
  return (
    typeof prompt === 'object' &&
    !Array.isArray(prompt) &&
    prompt.type === 'preset' &&
    prompt.append === REVIEW_SYSTEM_PROMPT
  );
}

const queryFn = fakeQuery(async call => {
  if (isReview(call)) {
    return new Promise<Partial<SDKResultMessage>>(() => {});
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

process.exitCode = await main(process.argv.slice(2), {
  queryFn,
  factoryHome: process.env.FACTORY_HOME!,
  stdout: s => process.stdout.write(s),
});
