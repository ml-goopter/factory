import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {after, test} from 'node:test';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import {createFactoryServer} from '../src/mcp-server.js';
import {
  SKILLS_DIR,
  skillPromptText,
  stripFrontmatter,
} from '../src/skill-prompts.js';

// build/test/skill-prompts.test.js -> <package>/skills
const PACKAGE_SKILLS = fileURLToPath(new URL('../../skills/', import.meta.url));

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, {recursive: true, force: true});
});

async function connect(): Promise<Client> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'factory-prompts-'));
  dirs.push(home);
  const server = createFactoryServer({
    factoryHome: home,
    maxRuns: 20,
    spawn: () => process.pid,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function fileBody(name: string): Promise<string> {
  const text = await readFile(
    path.join(PACKAGE_SKILLS, name, 'SKILL.md'),
    'utf8',
  );
  assert.match(text, /^---\n/);
  const end = text.indexOf('\n---\n', 4);
  assert.ok(end > 0, 'SKILL.md has a closing frontmatter line');
  return text.slice(end + 5).replace(/^\n+/, '');
}

function promptText(result: {
  messages: Array<{role: string; content: {type: string; text?: string}}>;
}): string {
  assert.equal(result.messages.length, 1);
  const [message] = result.messages;
  assert.equal(message.role, 'user');
  assert.equal(message.content.type, 'text');
  return message.content.text ?? '';
}

void test('SKILLS_DIR is the package skills folder', () => {
  assert.equal(path.resolve(SKILLS_DIR), path.resolve(PACKAGE_SKILLS));
});

void test('the server lists the two skill prompts with their arguments', async () => {
  const client = await connect();
  const {prompts} = await client.listPrompts();
  const byName = new Map(prompts.map(p => [p.name, p]));
  assert.deepEqual([...byName.keys()].sort(), [
    'factory-implement',
    'factory-runs',
  ]);
  assert.deepEqual(
    byName.get('factory-implement')?.arguments?.map(a => [a.name, a.required]),
    [['request', true]],
  );
  assert.deepEqual(
    byName.get('factory-runs')?.arguments?.map(a => [a.name, !!a.required]),
    [['args', false]],
  );
});

void test('factory-implement returns the skill body followed by the request', async () => {
  const client = await connect();
  const body = await fileBody('factory-implement');
  const request = "add a hello() function to src/greet.ts that returns 'hello'";
  const text = promptText(
    await client.getPrompt({
      name: 'factory-implement',
      arguments: {request},
    }),
  );
  assert.equal(text, `${body.trimEnd()}\n\nARGUMENTS: ${request}\n`);
  assert.ok(text.startsWith('# factory-implement\n'));
  assert.ok(!text.includes('\nname: factory-implement\n'));
});

void test('factory-runs returns the skill body, with args when given', async () => {
  const client = await connect();
  const body = await fileBody('factory-runs');
  const bare = promptText(await client.getPrompt({name: 'factory-runs'}));
  assert.equal(bare, body);
  assert.ok(bare.startsWith('# factory-runs\n'));

  const withArgs = promptText(
    await client.getPrompt({
      name: 'factory-runs',
      arguments: {args: 'resume 20261203T120000-abc123 use main'},
    }),
  );
  assert.equal(
    withArgs,
    `${body.trimEnd()}\n\nARGUMENTS: resume 20261203T120000-abc123 use main\n`,
  );
});

void test('the skills name tools without a client prefix', async () => {
  for (const name of ['factory-implement', 'factory-runs']) {
    const body = await fileBody(name);
    const prefixed = body.match(/mcp__factory__\w+/g) ?? [];
    // Only the one example of a client prefix remains.
    assert.equal(prefixed.length, 1, `${name}: ${prefixed.join(', ')}`);
    assert.match(body, /may add a prefix such as `mcp__factory__`/);
  }
});

void test('the skills report the new severities, strengths and declinedToJudge', async () => {
  for (const name of ['factory-implement', 'factory-runs']) {
    const body = await fileBody(name);
    assert.doesNotMatch(body, /\bblocking\b|\bnit\b/, name);
    assert.match(body, /open findings, critical first, then important/, name);
    assert.match(body, /every minor finding \(`nits`\) in full/, name);
    assert.match(body, /`strengths` and `declinedToJudge`/, name);
  }
});

void test('the session answers only the agent questions in blockers, never the finding lines', async () => {
  const implement = await fileBody('factory-implement');
  assert.match(
    implement,
    /read the agent's questions: the entries of `blockers` that are not finding lines/,
  );
  assert.match(
    implement,
    /Never answer, dispute or excuse a finding in your answer/,
  );
  assert.match(implement, /Open findings do not stop you from answering/);
  const runs = await fileBody('factory-runs');
  assert.match(runs, /The answer is for the agent's questions/);
});

void test('stripFrontmatter drops only the leading block', () => {
  assert.equal(
    stripFrontmatter('---\nname: x\n---\n\n# x\n---\nbody\n'),
    '# x\n---\nbody\n',
  );
  assert.equal(stripFrontmatter('# no frontmatter\n'), '# no frontmatter\n');
  assert.equal(skillPromptText('body\n', '  '), 'body\n');
  assert.equal(skillPromptText('body\n', ' arg '), 'body\n\nARGUMENTS: arg\n');
});
