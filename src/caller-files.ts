import {randomUUID} from 'node:crypto';
import {constants, type Stats} from 'node:fs';
import {
  access,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import type {PipelineRequest} from './contracts.js';

export const CALLER_PLUGIN_NAME = 'caller';
export const MAX_SYSTEM_PROMPT_BYTES = 65536;
export const MAX_SKILLS_BYTES = 10485760;

export interface CallerFiles {
  systemPrompt?: string;
  plugin?: {path: string; skills: string[]};
}

interface Skill {
  name: string;
  source: string;
  real: string;
}

interface ValidatedFiles {
  prompt?: Buffer;
  skills?: Skill[];
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROMPT_FIELD = 'implementation.systemPromptFile';
const SKILLS_FIELD = 'implementation.skillsDir';
const SKILLS_LIST = 'skills.json';

export function callerDir(runPath: string): string {
  return path.join(runPath, 'caller');
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown';
}

function notCopyable(name: string, code: string): Error {
  return new Error(`${SKILLS_FIELD}: ${name} could not be copied: ${code}`);
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function statOrUndefined(target: string): Promise<Stats | undefined> {
  try {
    return await stat(target);
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

async function validatePrompt(file: string): Promise<Buffer> {
  if (!path.isAbsolute(file)) {
    throw new Error(`${PROMPT_FIELD} must be absolute`);
  }
  const info = await statOrUndefined(file);
  if (!info) {
    throw new Error(`${PROMPT_FIELD} not found: ${file}`);
  }
  if (!info.isFile()) {
    throw new Error(`${PROMPT_FIELD} is not a file: ${file}`);
  }
  if (info.size > MAX_SYSTEM_PROMPT_BYTES) {
    throw new Error(
      `${PROMPT_FIELD} is larger than ${MAX_SYSTEM_PROMPT_BYTES} bytes`,
    );
  }
  const bytes = await readFile(file);
  if (bytes.length > MAX_SYSTEM_PROMPT_BYTES) {
    throw new Error(
      `${PROMPT_FIELD} is larger than ${MAX_SYSTEM_PROMPT_BYTES} bytes`,
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw new Error(`${PROMPT_FIELD} is not valid UTF-8`);
  }
  if (text.trim() === '') {
    throw new Error(`${PROMPT_FIELD} is empty`);
  }
  return bytes;
}

const ALLOWED_KEYS = [
  'name',
  'description',
  'license',
  'version',
  'argument-hint',
  'when_to_use',
];

function frontmatterLines(text: string): string[] | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  if (lines[0] !== '---') {
    return undefined;
  }
  const end = lines.indexOf('---', 1);
  if (end === -1) {
    return undefined;
  }
  return lines.slice(1, end);
}

function frontmatterName(lines: string[]): string | undefined {
  for (const line of lines) {
    const match = /^name:\s*(.+)$/.exec(line);
    if (match) {
      const name = match[1]
        .trim()
        .replace(/^(["'])(.*)\1$/, '$2')
        .trim();
      return name === '' ? undefined : name;
    }
  }
  return undefined;
}

function refusedFrontmatter(lines: string[]): string | undefined {
  for (const line of lines) {
    if (line.trim() === '' || line.startsWith('#') || /^\s/.test(line)) {
      continue;
    }
    const match = /^(["']?)([^\s"':#{?\-[][^"':]*?)\1\s*:(\s|$)/.exec(line);
    if (!match) {
      return line;
    }
    if (!ALLOWED_KEYS.includes(match[2])) {
      return match[2];
    }
  }
  return undefined;
}

async function inspectSkillFolder(
  name: string,
  root: string,
  budget: {bytes: number},
): Promise<void> {
  const visit = async (dir: string, ancestors: string[]): Promise<void> => {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      throw notCopyable(name, errorCode(error));
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      let target = full;
      let info: Stats;
      try {
        info = await lstat(full);
        if (info.isSymbolicLink()) {
          target = await realpath(full);
          if (!isWithin(root, target)) {
            throw new Error(
              `${SKILLS_FIELD}: ${name} links outside its folder: ${path.relative(root, full)}`,
            );
          }
          info = await stat(target);
        }
        if (info.isFile()) {
          await access(target, constants.R_OK);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === undefined) {
          throw error;
        }
        throw notCopyable(name, errorCode(error));
      }
      if (info.isDirectory()) {
        if (ancestors.includes(target)) {
          throw notCopyable(name, 'ELOOP');
        }
        await visit(target, [...ancestors, target]);
      } else if (info.isFile()) {
        budget.bytes += info.size;
        if (budget.bytes > MAX_SKILLS_BYTES) {
          throw new Error(
            `${SKILLS_FIELD} is larger than ${MAX_SKILLS_BYTES} bytes`,
          );
        }
      }
    }
  };
  await visit(root, [root]);
}

async function validateSkills(dir: string): Promise<Skill[]> {
  if (!path.isAbsolute(dir)) {
    throw new Error(`${SKILLS_FIELD} must be absolute`);
  }
  const info = await statOrUndefined(dir);
  if (!info) {
    throw new Error(`${SKILLS_FIELD} not found: ${dir}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`${SKILLS_FIELD} is not a directory: ${dir}`);
  }
  const names = (await readdir(dir))
    .filter(name => !name.startsWith('.'))
    .sort();
  const skills: Skill[] = [];
  for (const name of names) {
    const source = path.join(dir, name);
    let info: Stats;
    let real: string;
    try {
      info = await stat(source);
      real = await realpath(source);
    } catch (error) {
      throw notCopyable(name, errorCode(error));
    }
    if (info.isDirectory()) {
      skills.push({name, source, real});
    }
  }
  if (skills.length === 0) {
    throw new Error(
      `${SKILLS_FIELD} has no skills (expected <name>/SKILL.md folders)`,
    );
  }
  const budget = {bytes: 0};
  for (const {name, source, real} of skills) {
    if (!SKILL_NAME.test(name)) {
      throw new Error(
        `${SKILLS_FIELD}: ${name} is not a valid skill name (lowercase letters, digits and hyphens, at most 64 characters)`,
      );
    }
    const skillFile = path.join(source, 'SKILL.md');
    const skillInfo = await statOrUndefined(skillFile);
    if (!skillInfo?.isFile()) {
      throw new Error(`${SKILLS_FIELD}: ${name} has no SKILL.md`);
    }
    const lines = frontmatterLines(await readFile(skillFile, 'utf8')) ?? [];
    if (lines.some(line => /[\u0085\u2028\u2029]/.test(line))) {
      throw new Error(
        `${SKILLS_FIELD}: ${name}/SKILL.md has an unsupported line break`,
      );
    }
    const found = frontmatterName(lines);
    if (found !== name) {
      throw new Error(
        `${SKILLS_FIELD}: ${name}/SKILL.md frontmatter name is ${found ?? 'missing'}, expected ${name}`,
      );
    }
    const refused = refusedFrontmatter(lines);
    if (refused !== undefined) {
      throw new Error(
        `${SKILLS_FIELD}: ${name}/SKILL.md sets ${refused}, which factory does not allow`,
      );
    }
    await inspectSkillFolder(name, real, budget);
  }
  return skills;
}

async function validated(request: PipelineRequest): Promise<ValidatedFiles> {
  const {systemPromptFile, skillsDir} = request.implementation ?? {};
  const files: ValidatedFiles = {};
  if (systemPromptFile !== undefined) {
    files.prompt = await validatePrompt(systemPromptFile);
  }
  if (skillsDir !== undefined) {
    files.skills = await validateSkills(skillsDir);
  }
  return files;
}

export async function validateCallerFiles(
  request: PipelineRequest,
): Promise<void> {
  await validated(request);
}

export async function copyCallerFiles(
  request: PipelineRequest,
  runPath: string,
): Promise<void> {
  const {prompt, skills} = await validated(request);
  if (!prompt && !skills) {
    return;
  }
  const runReal = await realpath(runPath);
  for (const {name, real} of skills ?? []) {
    if (isWithin(real, runReal)) {
      throw notCopyable(name, 'ERR_FS_CP_EINVAL');
    }
  }
  const temp = path.join(runPath, `caller.tmp-${randomUUID()}`);
  try {
    await mkdir(temp);
    if (prompt) {
      await writeFile(path.join(temp, 'system-prompt.md'), prompt);
    }
    if (skills) {
      await writePlugin(path.join(temp, 'plugin'), skills);
      await writeFile(
        path.join(temp, SKILLS_LIST),
        JSON.stringify(skills.map(skill => skill.name)) + '\n',
      );
    }
    await rename(temp, callerDir(runPath));
  } catch (error) {
    await rm(temp, {recursive: true, force: true});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      throw new Error(`Run copy exists: ${callerDir(runPath)}`);
    }
    throw error;
  }
}

async function writePlugin(pluginPath: string, skills: Skill[]): Promise<void> {
  await mkdir(path.join(pluginPath, '.claude-plugin'), {recursive: true});
  await writeFile(
    path.join(pluginPath, '.claude-plugin', 'plugin.json'),
    JSON.stringify({name: CALLER_PLUGIN_NAME}, null, 2) + '\n',
  );
  for (const {name, source} of skills) {
    const target = path.join(pluginPath, 'skills', name);
    try {
      await cp(source, target, {recursive: true, dereference: true});
      await access(path.join(target, 'SKILL.md'), constants.R_OK);
    } catch (error) {
      throw notCopyable(name, errorCode(error));
    }
  }
}

async function readCopy<T>(copy: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isMissing(error)) {
      throw new Error(`Run copy missing: ${copy}`);
    }
    throw error;
  }
}

async function listedSkills(dir: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path.join(dir, SKILLS_LIST), 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
  return JSON.parse(text) as string[];
}

export async function loadCallerFiles(
  request: PipelineRequest,
  runPath: string,
): Promise<CallerFiles | undefined> {
  const {systemPromptFile, skillsDir} = request.implementation ?? {};
  if (systemPromptFile === undefined && skillsDir === undefined) {
    return undefined;
  }
  const dir = callerDir(runPath);
  const files: CallerFiles = {};
  if (systemPromptFile !== undefined) {
    const copy = path.join(dir, 'system-prompt.md');
    files.systemPrompt = await readCopy(copy, () => readFile(copy, 'utf8'));
  }
  if (skillsDir !== undefined) {
    const pluginPath = path.join(dir, 'plugin');
    const skillsPath = path.join(pluginPath, 'skills');
    const entries = await readCopy(skillsPath, () =>
      readdir(skillsPath, {withFileTypes: true}),
    );
    const names = entries
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
    for (const listed of await listedSkills(dir)) {
      if (!names.includes(listed)) {
        throw new Error(`Run copy missing: ${path.join(skillsPath, listed)}`);
      }
    }
    for (const name of names) {
      const skillFile = path.join(skillsPath, name, 'SKILL.md');
      await readCopy(skillFile, () => access(skillFile, constants.R_OK));
    }
    files.plugin = {
      path: pluginPath,
      skills: names.map(name => `${CALLER_PLUGIN_NAME}:${name}`),
    };
  }
  return files;
}
