import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import {main} from '../src/cli.js';
import type {Exec, InstallEnv, LinkFs} from '../src/install.js';
import {defaultInstallEnv} from '../src/install.js';
import {createFactoryServer} from '../src/mcp-server.js';
import {fakeQuery} from './helpers/fake-query.js';

const EXEC_PATH = '/opt/node/bin/node';
const ROOT = '/opt/factory';
const CLI = `${ROOT}/build/src/cli.js`;
const HOME = '/home/me';
const CWD = '/work/repo';
const FACTORY_HOME = '/data/factory-home';

const neverCalled = fakeQuery(() => {
  throw new Error('agent should not be called');
});

type Entry = {kind: 'link'; target: string} | {kind: 'file'} | {kind: 'dir'};

interface FakeFs extends LinkFs {
  entries: Map<string, Entry>;
  writes: string[];
}

function fakeFs(initial: Record<string, Entry> = {}): FakeFs {
  const entries = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    entries,
    writes,
    async lstat(file) {
      const entry = entries.get(file);
      return entry === undefined
        ? undefined
        : {isSymbolicLink: () => entry.kind === 'link'};
    },
    async readlink(file) {
      const entry = entries.get(file);
      if (entry?.kind !== 'link') throw new Error(`not a link: ${file}`);
      return entry.target;
    },
    async mkdir(dir) {
      writes.push(`mkdir ${dir}`);
      entries.set(dir, {kind: 'dir'});
    },
    async symlink(target, file) {
      if (entries.has(file)) throw new Error(`EEXIST ${file}`);
      writes.push(`symlink ${file} -> ${target}`);
      entries.set(file, {kind: 'link', target});
    },
  };
}

interface ExecCall {
  command: string;
  args: string[];
}

function fakeExec(code = 0): {exec: Exec; calls: ExecCall[]} {
  const calls: ExecCall[] = [];
  return {
    calls,
    exec: async (command, args) => {
      calls.push({command, args});
      return {
        code,
        stdout: code === 0 ? 'Added stdio MCP server factory\n' : '',
        stderr: code === 0 ? '' : 'MCP server factory already exists\n',
      };
    },
  };
}

async function runInstall(
  argv: string[],
  install: Partial<InstallEnv> = {},
): Promise<{code: number; out: string; err: string}> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(['install', ...argv], {
    queryFn: neverCalled,
    factoryHome: '/unused',
    stdout: s => out.push(s),
    stderr: s => err.push(s),
    install: {
      execPath: EXEC_PATH,
      cliPath: CLI,
      packageRoot: ROOT,
      factoryHome: FACTORY_HOME,
      homeDir: HOME,
      cwd: CWD,
      exec: async () => {
        throw new Error('exec should not be called');
      },
      fs: fakeFs(),
      ...install,
    },
  });
  return {code, out: out.join(''), err: err.join('')};
}

const EXPECTED_ADD_ARGS = (scope: string) => [
  'mcp',
  'add',
  '--scope',
  scope,
  'factory',
  '-e',
  `FACTORY_HOME=${FACTORY_HOME}`,
  '--',
  EXEC_PATH,
  CLI,
  'serve-mcp',
];

async function registeredToolNames(): Promise<string[]> {
  const server = createFactoryServer({
    factoryHome: '/unused',
    maxRuns: 1,
    spawn: () => 0,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'test', version: '1.0.0'});
  await server.connect(b);
  await client.connect(a);
  const {tools} = await client.listTools();
  await client.close();
  return tools.map(tool => tool.name);
}

void test('install --mcp-json prints an mcpServers block', async () => {
  const {code, out, err} = await runInstall(['--mcp-json']);
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.deepEqual(JSON.parse(out), {
    mcpServers: {
      factory: {
        type: 'stdio',
        command: EXEC_PATH,
        args: [CLI, 'serve-mcp'],
        env: {FACTORY_HOME},
      },
    },
  });
});

void test('install --paperclip prints a template with the server tools', async () => {
  const {code, out, err} = await runInstall(['--paperclip']);
  assert.equal(code, 0);
  const body = JSON.parse(out) as Record<string, unknown>;
  assert.equal(body.command, EXEC_PATH);
  assert.deepEqual(body.args, [CLI, 'serve-mcp']);
  assert.deepEqual(body.envKeys, ['FACTORY_HOME', 'ANTHROPIC_API_KEY']);
  const expected = await registeredToolNames();
  assert.ok(expected.includes('start_pipeline'));
  assert.deepEqual(body.tools, expected);
  assert.match(err, /Create the stdio command template/);
  assert.match(err, /Map the draft factory connection/);
  assert.match(err, /Install the template on the agent/);
});

void test('install --paperclip takes its tool list from listTools', async () => {
  const {out} = await runInstall(['--paperclip'], {
    listTools: async () => ['only_tool'],
  });
  assert.deepEqual((JSON.parse(out) as {tools: string[]}).tools, ['only_tool']);
});

void test('install --claude-code adds the server and links skills for the user', async () => {
  const fs = fakeFs();
  const {exec, calls} = fakeExec();
  const {code, out, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 0, err);
  assert.deepEqual(calls, [
    {command: 'claude', args: EXPECTED_ADD_ARGS('user')},
  ]);
  const skills = path.join(HOME, '.claude', 'skills');
  assert.deepEqual(fs.writes, [
    `mkdir ${skills}`,
    `symlink ${skills}/factory-implement -> ${ROOT}/skills/factory-implement`,
    `symlink ${skills}/factory-runs -> ${ROOT}/skills/factory-runs`,
  ]);
  assert.match(out, /Added stdio MCP server factory/);
});

void test('install --claude-code --scope project links into the current directory', async () => {
  const fs = fakeFs();
  const {exec, calls} = fakeExec();
  const {code} = await runInstall(['--claude-code', '--scope', 'project'], {
    fs,
    exec,
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    {command: 'claude', args: EXPECTED_ADD_ARGS('project')},
  ]);
  const skills = path.join(CWD, '.claude', 'skills');
  assert.deepEqual(fs.writes, [
    `mkdir ${skills}`,
    `symlink ${skills}/factory-implement -> ${ROOT}/skills/factory-implement`,
    `symlink ${skills}/factory-runs -> ${ROOT}/skills/factory-runs`,
  ]);
});

void test('install --claude-code leaves already-correct links alone', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const fs = fakeFs({
    [`${skills}/factory-implement`]: {
      kind: 'link',
      target: `${ROOT}/skills/factory-implement`,
    },
    [`${skills}/factory-runs`]: {
      kind: 'link',
      target: `${ROOT}/skills/factory-runs`,
    },
  });
  const {exec, calls} = fakeExec();
  const {code, out} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 0);
  assert.deepEqual(fs.writes, []);
  assert.equal(calls.length, 1);
  assert.match(out, /Already linked: .*factory-implement/);
  assert.match(out, /Already linked: .*factory-runs/);
});

void test('install --claude-code accepts a relative link to the same target', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const relative = path.relative(skills, `${ROOT}/skills/factory-runs`);
  const fs = fakeFs({
    [`${skills}/factory-runs`]: {kind: 'link', target: relative},
  });
  const {exec} = fakeExec();
  const {code} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 0);
  assert.deepEqual(fs.writes, [
    `mkdir ${skills}`,
    `symlink ${skills}/factory-implement -> ${ROOT}/skills/factory-implement`,
  ]);
});

void test('install --claude-code refuses to replace a different link', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const fs = fakeFs({
    [`${skills}/factory-runs`]: {kind: 'link', target: '/elsewhere/runs'},
  });
  const {exec, calls} = fakeExec();
  const {code, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 1);
  assert.deepEqual(fs.writes, []);
  assert.deepEqual(calls, []);
  assert.match(
    err,
    /Refusing to overwrite: .*factory-runs links to \/elsewhere\/runs, not \/opt\/factory\/skills\/factory-runs/,
  );
});

void test('install --claude-code refuses to replace an existing folder', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const fs = fakeFs({[`${skills}/factory-implement`]: {kind: 'dir'}});
  const {exec, calls} = fakeExec();
  const {code, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 1);
  assert.deepEqual(fs.writes, []);
  assert.deepEqual(calls, []);
  assert.match(err, /factory-implement exists and is not a symlink/);
});

void test('install --claude-code refuses to replace an existing file', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const fs = fakeFs({[`${skills}/factory-implement`]: {kind: 'file'}});
  const {exec, calls} = fakeExec();
  const {code, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 1);
  assert.deepEqual(fs.writes, []);
  assert.deepEqual(calls, []);
  assert.match(err, /factory-implement exists and is not a symlink/);
});

void test('install --claude-code --dry-run prints the plan and changes nothing', async () => {
  const skills = path.join(HOME, '.claude', 'skills');
  const fs = fakeFs({
    [`${skills}/factory-runs`]: {
      kind: 'link',
      target: `${ROOT}/skills/factory-runs`,
    },
  });
  const {exec, calls} = fakeExec();
  const {code, out} = await runInstall(
    ['--claude-code', '--dry-run', '--scope', 'user'],
    {fs, exec},
  );
  assert.equal(code, 0);
  assert.deepEqual(fs.writes, []);
  assert.deepEqual(calls, []);
  assert.equal(
    out,
    [
      `Would run: claude ${EXPECTED_ADD_ARGS('user').join(' ')}`,
      `Would link: ${skills}/factory-implement -> ${ROOT}/skills/factory-implement`,
      `Already linked: ${skills}/factory-runs -> ${ROOT}/skills/factory-runs`,
      '',
    ].join('\n'),
  );
});

void test('install --claude-code reports a failed claude mcp add', async () => {
  const fs = fakeFs({});
  const {exec} = fakeExec(1);
  const {code, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 1);
  assert.match(err, /already exists/);
  assert.match(err, /claude mcp remove --scope user factory/);
  assert.deepEqual(fs.writes, []);
});

void test('install --claude-code says when claude is not on PATH', async () => {
  const fs = fakeFs({});
  const {exec} = fakeExec(127);
  const {code, err} = await runInstall(['--claude-code'], {fs, exec});
  assert.equal(code, 1);
  assert.match(err, /claude not found on PATH/);
  assert.doesNotMatch(err, /claude mcp remove/);
  assert.deepEqual(fs.writes, []);
});

for (const argv of [
  [],
  ['--unknown'],
  ['--claude-code', '--scope'],
  ['--claude-code', '--scope', 'global'],
  ['--claude-code', '--mcp-json'],
  ['--mcp-json', '--dry-run'],
  ['--paperclip', 'extra'],
]) {
  void test(`install ${JSON.stringify(argv)} prints usage and exits 2`, async () => {
    const {code, out} = await runInstall(argv);
    assert.equal(code, 2);
    assert.match(out, /^Usage: .*factory install --claude-code/);
  });
}

void test('defaultInstallEnv uses absolute paths and the package root', () => {
  const io = {stdout: () => {}, stderr: () => {}};
  const env = defaultInstallEnv(io, {});
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
  );
  assert.equal(env.execPath, process.execPath);
  assert.equal(env.cliPath, path.join(root, 'build', 'src', 'cli.js'));
  assert.equal(env.packageRoot, root);
  assert.equal(env.factoryHome, root);
  assert.equal(
    defaultInstallEnv(io, {FACTORY_HOME: '/srv/factory'}).factoryHome,
    '/srv/factory',
  );
});
