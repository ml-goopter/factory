import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, readdir, readFile, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {PACKAGE_ROOT, resolveFactoryHome} from './factory-home.js';

export type CheckLevel = 'error' | 'warning';

export interface HealthCheck {
  name: string;
  ok: boolean;
  level: CheckLevel;
  detail: string;
  fix?: string;
}

export interface HealthReport {
  ok: boolean;
  checks: HealthCheck[];
}

export interface FileInfo {
  mtimeMs: number;
  isDirectory: boolean;
}

export interface HealthFs {
  /** undefined when the path does not exist. */
  stat(file: string): Promise<FileInfo | undefined>;
  /** Every file below dir, relative to it; [] when dir does not exist. */
  listFiles(dir: string): Promise<string[]>;
  isWritable(file: string): Promise<boolean>;
  /** undefined when the file cannot be read. */
  readFile(file: string): Promise<string | undefined>;
}

export interface ExecResult {
  ok: boolean;
  stdout: string;
  notFound?: boolean;
}

/** Runs a program without a shell; ok is false when it cannot start or exits non-zero. */
export type HealthExec = (file: string, args: string[]) => Promise<ExecResult>;

export interface HealthDeps {
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  packageRoot: string;
  homeDir: string;
  fs: HealthFs;
  exec: HealthExec;
  factoryHome?: string;
}

const MIN_NODE_MAJOR = 22;
const EXEC_TIMEOUT_MS = 10_000;

function pass(
  name: string,
  detail: string,
  level: CheckLevel = 'error',
): HealthCheck {
  return {name, ok: true, level, detail};
}

function fail(
  name: string,
  detail: string,
  fix: string,
  level: CheckLevel = 'error',
): HealthCheck {
  return {name, ok: false, level, detail, fix};
}

export function checkNode(deps: HealthDeps): HealthCheck {
  const major = Number(/^v?(\d+)/.exec(deps.nodeVersion)?.[1]);
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) {
    return pass('node', `Node ${deps.nodeVersion}`);
  }
  return fail(
    'node',
    `Node ${deps.nodeVersion} is older than ${MIN_NODE_MAJOR}`,
    `Install Node ${MIN_NODE_MAJOR} or later.`,
  );
}

export async function checkBuild(deps: HealthDeps): Promise<HealthCheck> {
  const root = deps.packageRoot;
  const cliFile = path.join(root, 'build', 'src', 'cli.js');
  const buildFix = `Run npm run build in ${root}.`;
  const built = await deps.fs.stat(cliFile);
  if (built === undefined) {
    return fail('build', `${cliFile} not found`, buildFix);
  }
  const srcDir = path.join(root, 'src');
  const sources = (await deps.fs.listFiles(srcDir)).filter(file =>
    file.endsWith('.ts'),
  );
  let newest: {file: string; mtimeMs: number} | undefined;
  for (const file of sources) {
    const info = await deps.fs.stat(path.join(srcDir, file));
    if (info !== undefined && (!newest || info.mtimeMs > newest.mtimeMs)) {
      newest = {file, mtimeMs: info.mtimeMs};
    }
  }
  if (newest !== undefined && newest.mtimeMs > built.mtimeMs) {
    return fail(
      'build',
      `${cliFile} is older than ${path.join('src', newest.file)}`,
      buildFix,
    );
  }
  return pass(
    'build',
    `${cliFile} is up to date with ${sources.length} source files`,
  );
}

async function nearestExisting(
  deps: HealthDeps,
  start: string,
): Promise<{dir: string; info: FileInfo} | undefined> {
  let dir = start;
  for (;;) {
    const info = await deps.fs.stat(dir);
    if (info !== undefined) return {dir, info};
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function checkFactoryHome(deps: HealthDeps): Promise<HealthCheck> {
  const home = resolveFactoryHome(deps.env, deps.packageRoot);
  const resolved = path.resolve(deps.factoryHome ?? home.path);
  const source =
    resolved !== path.resolve(home.path)
      ? 'as configured'
      : home.source === 'env'
        ? 'from FACTORY_HOME'
        : 'default: package root';
  const found = `${resolved} (${source})`;
  const existing = await nearestExisting(deps, resolved);
  if (existing === undefined) {
    return fail(
      'factory-home',
      `${found}: no existing parent folder`,
      'Set FACTORY_HOME to a writable folder, or unset it.',
    );
  }
  if (!existing.info.isDirectory) {
    return fail(
      'factory-home',
      `${found}: ${existing.dir} is not a folder`,
      'Set FACTORY_HOME to a writable folder, or unset it.',
    );
  }
  if (!(await deps.fs.isWritable(existing.dir))) {
    return fail(
      'factory-home',
      `${found}: ${existing.dir} is not writable`,
      `Make ${existing.dir} writable, or set FACTORY_HOME to a writable folder.`,
    );
  }
  const note =
    existing.dir === resolved
      ? 'writable'
      : `does not exist yet; ${existing.dir} is writable`;
  return pass('factory-home', `${found}, ${note}`);
}

function hasOauthAccount(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return false;
    const account = (value as {oauthAccount?: unknown}).oauthAccount;
    return typeof account === 'object' && account !== null;
  } catch {
    return false;
  }
}

/**
 * Looks for a login the Agent SDK can use, from the environment and files
 * only. On macOS Claude Code keeps the token in the Keychain, so the account
 * entry in its global config file stands for the login there.
 */
export async function checkClaudeLogin(deps: HealthDeps): Promise<HealthCheck> {
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    if (deps.env[key]) return pass('claude-login', `${key} is set`);
  }
  const configured = deps.env.CLAUDE_CONFIG_DIR;
  const configDir = configured
    ? path.resolve(configured)
    : path.join(deps.homeDir, '.claude');
  const credentials = path.join(configDir, '.credentials.json');
  if ((await deps.fs.stat(credentials)) !== undefined) {
    return pass('claude-login', `Claude Code login in ${credentials}`);
  }
  const globalConfig = configured
    ? path.join(configDir, '.claude.json')
    : path.join(deps.homeDir, '.claude.json');
  if (hasOauthAccount(await deps.fs.readFile(globalConfig))) {
    return pass('claude-login', `Claude Code login in ${globalConfig}`);
  }
  return fail(
    'claude-login',
    `No ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN, and no Claude Code login in ${credentials} or ${globalConfig}`,
    'Run claude and log in with /login, or set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN (from claude setup-token) where factory starts. With CLAUDE_CONFIG_DIR, log in with the same value.',
  );
}

export async function checkGit(deps: HealthDeps): Promise<HealthCheck> {
  const version = await deps.exec('git', ['--version']);
  if (!version.ok) {
    return fail('git', 'git not found on PATH', 'Install git.');
  }
  const missing: string[] = [];
  for (const key of ['user.name', 'user.email']) {
    const value = await deps.exec('git', ['config', '--global', key]);
    if (!value.ok || value.stdout.trim() === '') missing.push(key);
  }
  const found = version.stdout.trim();
  if (missing.length > 0) {
    return fail(
      'git',
      `${found}; global ${missing.join(' and ')} not set`,
      missing
        .map(key => `git config --global ${key} "<${key.slice(5)}>"`)
        .join('; '),
    );
  }
  return pass('git', `${found}; global user.name and user.email set`);
}

export async function checkClaudeCli(deps: HealthDeps): Promise<HealthCheck> {
  const version = await deps.exec('claude', ['--version']);
  if (version.ok) {
    return pass('claude-cli', `claude ${version.stdout.trim()}`, 'warning');
  }
  if (version.notFound === true) {
    return fail(
      'claude-cli',
      'claude not found on PATH; runs still work, but the skills and the MCP registration need Claude Code',
      'Install Claude Code: npm install -g @anthropic-ai/claude-code',
      'warning',
    );
  }
  return fail(
    'claude-cli',
    'claude --version failed or timed out',
    'Run claude --version by hand and fix what it reports.',
    'warning',
  );
}

interface CheckSpec {
  name: string;
  level: CheckLevel;
  fix: string;
  run: (deps: HealthDeps) => HealthCheck | Promise<HealthCheck>;
}

const CHECKS: CheckSpec[] = [
  {
    name: 'node',
    level: 'error',
    fix: 'Install Node 22 or later.',
    run: checkNode,
  },
  {
    name: 'build',
    level: 'error',
    fix: 'Make the package root readable and run npm run build there.',
    run: checkBuild,
  },
  {
    name: 'factory-home',
    level: 'error',
    fix: 'Make the folder accessible and writable, or set FACTORY_HOME to a writable folder.',
    run: checkFactoryHome,
  },
  {
    name: 'claude-login',
    level: 'error',
    fix: 'Make the Claude config folder readable, or set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN.',
    run: checkClaudeLogin,
  },
  {
    name: 'git',
    level: 'error',
    fix: 'Install git and set a global user.name and user.email.',
    run: checkGit,
  },
  {
    name: 'claude-cli',
    level: 'warning',
    fix: 'Install Claude Code: npm install -g @anthropic-ai/claude-code',
    run: checkClaudeCli,
  },
];

/** Runs one check; an error it throws becomes that check's failure. */
async function runCheck(
  spec: CheckSpec,
  deps: HealthDeps,
): Promise<HealthCheck> {
  try {
    return await spec.run(deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(spec.name, `could not check: ${message}`, spec.fix, spec.level);
  }
}

export async function runHealthChecks(deps: HealthDeps): Promise<HealthReport> {
  const checks = await Promise.all(CHECKS.map(spec => runCheck(spec, deps)));
  return {
    ok: checks.every(check => check.ok || check.level === 'warning'),
    checks,
  };
}

export function formatCheck(check: HealthCheck): string {
  const mark = check.ok ? 'PASS' : check.level === 'warning' ? 'WARN' : 'FAIL';
  const fix = !check.ok && check.fix ? ` Fix: ${check.fix}` : '';
  return `${mark} ${check.name}: ${check.detail}${fix}`;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export const nodeHealthFs: HealthFs = {
  async stat(file) {
    try {
      const info = await stat(file);
      return {mtimeMs: info.mtimeMs, isDirectory: info.isDirectory()};
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
        return undefined;
      }
      throw error;
    }
  },
  async listFiles(dir) {
    try {
      return await readdir(dir, {recursive: true});
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
  },
  async isWritable(file) {
    try {
      await access(file, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  async readFile(file) {
    try {
      return await readFile(file, 'utf8');
    } catch {
      return undefined;
    }
  },
};

export function nodeHealthExec(env: NodeJS.ProcessEnv): HealthExec {
  return (file, args) =>
    new Promise(resolve => {
      execFile(
        file,
        args,
        {env, timeout: EXEC_TIMEOUT_MS, encoding: 'utf8'},
        (error, stdout) =>
          resolve({
            ok: error === null,
            stdout,
            notFound:
              (error as NodeJS.ErrnoException | null)?.code === 'ENOENT',
          }),
      );
    });
}

export function defaultHealthDeps(
  env: NodeJS.ProcessEnv = process.env,
  factoryHome?: string,
): HealthDeps {
  return {
    env,
    factoryHome,
    nodeVersion: process.version,
    packageRoot: PACKAGE_ROOT,
    homeDir: os.homedir(),
    fs: nodeHealthFs,
    exec: nodeHealthExec(env),
  };
}

export function checkHealth(
  env: NodeJS.ProcessEnv = process.env,
  factoryHome?: string,
): Promise<HealthReport> {
  return runHealthChecks(defaultHealthDeps(env, factoryHome));
}
