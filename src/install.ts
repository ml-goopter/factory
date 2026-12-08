import {execFile} from 'node:child_process';
import {lstat, mkdir, readlink, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

import {createFactoryServer} from './mcp-server.js';

export type InstallScope = 'user' | 'project';

export type InstallTarget =
  | {kind: 'claude-code'; scope: InstallScope; dryRun: boolean}
  | {kind: 'mcp-json'}
  | {kind: 'paperclip'};

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (command: string, args: string[]) => Promise<ExecResult>;

export interface LinkFs {
  /** Returns undefined when nothing exists at file. */
  lstat(file: string): Promise<{isSymbolicLink(): boolean} | undefined>;
  readlink(file: string): Promise<string>;
  mkdir(dir: string): Promise<void>;
  symlink(target: string, file: string): Promise<void>;
}

export interface InstallEnv {
  execPath: string;
  cliPath: string;
  packageRoot: string;
  factoryHome: string;
  homeDir: string;
  cwd: string;
  exec: Exec;
  fs: LinkFs;
  listTools: () => Promise<string[]>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

export const SKILL_NAMES = ['factory-implement', 'factory-runs'] as const;
export const PAPERCLIP_ENV_KEYS = ['FACTORY_HOME', 'ANTHROPIC_API_KEY'];

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

function commandLine(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(' ');
}

export function defaultExec(): Exec {
  return (command, args) =>
    new Promise(resolve => {
      execFile(command, args, (error, stdout, stderr) => {
        if (error === null) {
          resolve({code: 0, stdout, stderr});
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          resolve({
            code: 127,
            stdout,
            stderr: `${command} was not found on PATH\n`,
          });
          return;
        }
        resolve({
          code: typeof code === 'number' ? code : 1,
          stdout,
          stderr: stderr || `${error.message}\n`,
        });
      });
    });
}

export const nodeLinkFs: LinkFs = {
  async lstat(file) {
    try {
      return await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  readlink: file => readlink(file),
  async mkdir(dir) {
    await mkdir(dir, {recursive: true});
  },
  symlink: (target, file) => symlink(target, file),
};

/** Lists the tools the factory MCP server registers, by asking the server. */
export async function serverToolNames(): Promise<string[]> {
  const server = createFactoryServer({
    factoryHome: os.tmpdir(),
    maxRuns: 1,
    spawn: () => {
      throw new Error('install never starts runs');
    },
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({name: 'factory-install', version: '1.0.0'});
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const {tools} = await client.listTools();
    return tools.map(tool => tool.name);
  } finally {
    await client.close();
    await server.close();
  }
}

export function defaultInstallEnv(
  io: {stdout: (s: string) => void; stderr: (s: string) => void},
  env: NodeJS.ProcessEnv = process.env,
): InstallEnv {
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const packageRoot = path.resolve(path.dirname(cliPath), '..', '..');
  const home = env.FACTORY_HOME;
  return {
    execPath: process.execPath,
    cliPath,
    packageRoot,
    factoryHome:
      home !== undefined && home !== '' ? path.resolve(home) : packageRoot,
    homeDir: os.homedir(),
    cwd: process.cwd(),
    exec: defaultExec(),
    fs: nodeLinkFs,
    listTools: serverToolNames,
    ...io,
  };
}

interface ServerSpec {
  command: string;
  args: string[];
  factoryHome: string;
}

function serverSpec(env: InstallEnv): ServerSpec {
  return {
    command: env.execPath,
    args: [env.cliPath, 'serve-mcp'],
    factoryHome: env.factoryHome,
  };
}

export function mcpJson(env: InstallEnv) {
  const spec = serverSpec(env);
  return {
    mcpServers: {
      factory: {
        type: 'stdio',
        command: spec.command,
        args: spec.args,
        env: {FACTORY_HOME: spec.factoryHome},
      },
    },
  };
}

export async function paperclipTemplate(env: InstallEnv) {
  const spec = serverSpec(env);
  return {
    name: 'factory',
    command: spec.command,
    args: spec.args,
    envKeys: [...PAPERCLIP_ENV_KEYS],
    tools: await env.listTools(),
  };
}

export function paperclipNote(env: InstallEnv): string {
  return [
    'Next steps in Paperclip:',
    '1. Create the stdio command template with the JSON above as the request body.',
    '2. Map the draft factory connection to that template, setting',
    `   FACTORY_HOME=${env.factoryHome} and ANTHROPIC_API_KEY.`,
    '3. Install the template on the agent.',
    '',
  ].join('\n');
}

export function claudeAddArgs(env: InstallEnv, scope: InstallScope): string[] {
  const spec = serverSpec(env);
  return [
    'mcp',
    'add',
    '--scope',
    scope,
    'factory',
    '-e',
    `FACTORY_HOME=${spec.factoryHome}`,
    '--',
    spec.command,
    ...spec.args,
  ];
}

export function skillsDir(env: InstallEnv, scope: InstallScope): string {
  return path.join(
    scope === 'user' ? env.homeDir : env.cwd,
    '.claude',
    'skills',
  );
}

type LinkPlan =
  | {kind: 'create'; link: string; target: string}
  | {kind: 'ok'; link: string; target: string}
  | {kind: 'conflict'; link: string; target: string; reason: string};

async function planLink(
  fs: LinkFs,
  link: string,
  target: string,
): Promise<LinkPlan> {
  const found = await fs.lstat(link);
  if (found === undefined) return {kind: 'create', link, target};
  if (!found.isSymbolicLink()) {
    return {
      kind: 'conflict',
      link,
      target,
      reason: `${link} exists and is not a symlink`,
    };
  }
  const current = await fs.readlink(link);
  if (path.resolve(path.dirname(link), current) === target) {
    return {kind: 'ok', link, target};
  }
  return {
    kind: 'conflict',
    link,
    target,
    reason: `${link} links to ${current}, not ${target}`,
  };
}

async function installClaudeCode(
  env: InstallEnv,
  scope: InstallScope,
  dryRun: boolean,
): Promise<number> {
  const dir = skillsDir(env, scope);
  const plans: LinkPlan[] = [];
  for (const name of SKILL_NAMES) {
    plans.push(
      await planLink(
        env.fs,
        path.join(dir, name),
        path.join(env.packageRoot, 'skills', name),
      ),
    );
  }
  const conflicts = plans.filter(plan => plan.kind === 'conflict');
  if (conflicts.length > 0) {
    for (const plan of conflicts) {
      env.stderr(
        `Refusing to overwrite: ${plan.reason}. Remove it, or point it at ${plan.target}, and run install again.\n`,
      );
    }
    env.stderr('Nothing was changed.\n');
    return 1;
  }
  const args = claudeAddArgs(env, scope);
  const shown = commandLine('claude', args);
  if (dryRun) {
    env.stdout(`Would run: ${shown}\n`);
    for (const plan of plans) {
      env.stdout(
        plan.kind === 'ok'
          ? `Already linked: ${plan.link} -> ${plan.target}\n`
          : `Would link: ${plan.link} -> ${plan.target}\n`,
      );
    }
    return 0;
  }
  env.stdout(`Running: ${shown}\n`);
  const result = await env.exec('claude', args);
  if (result.stdout !== '') env.stdout(result.stdout);
  if (result.stderr !== '') env.stderr(result.stderr);
  if (result.code === 127) {
    env.stderr(
      'claude not found on PATH. Install Claude Code and run install again. No skills were linked.\n',
    );
    return 1;
  }
  if (result.code !== 0) {
    env.stderr(
      `claude mcp add failed (exit ${result.code}). If factory is already registered in ${scope} scope, run \`claude mcp remove --scope ${scope} factory\` and install again. No skills were linked.\n`,
    );
    return 1;
  }
  if (plans.some(plan => plan.kind === 'create')) {
    await env.fs.mkdir(dir);
  }
  for (const plan of plans) {
    if (plan.kind === 'create') {
      await env.fs.symlink(plan.target, plan.link);
      env.stdout(`Linked: ${plan.link} -> ${plan.target}\n`);
    } else {
      env.stdout(`Already linked: ${plan.link} -> ${plan.target}\n`);
    }
  }
  return 0;
}

export async function install(
  target: InstallTarget,
  env: InstallEnv,
): Promise<number> {
  if (target.kind === 'mcp-json') {
    env.stdout(`${JSON.stringify(mcpJson(env), null, 2)}\n`);
    return 0;
  }
  if (target.kind === 'paperclip') {
    env.stdout(`${JSON.stringify(await paperclipTemplate(env), null, 2)}\n`);
    env.stderr(paperclipNote(env));
    return 0;
  }
  return installClaudeCode(env, target.scope, target.dryRun);
}
