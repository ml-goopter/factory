import type {Stats} from 'node:fs';
import {cp, mkdir, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';

import type {PipelineRequest} from './contracts.js';

export const CALLER_PLUGIN_NAME = 'caller';
export const MAX_SYSTEM_PROMPT_BYTES = 65536;

export interface CallerFiles {
  systemPrompt?: string;
  plugin?: {path: string; skills: string[]};
}

interface ValidatedFiles {
  prompt?: Buffer;
  skills?: {name: string; source: string}[];
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROMPT_FIELD = 'implementation.systemPromptFile';
const SKILLS_FIELD = 'implementation.skillsDir';

export function callerDir(runPath: string): string {
  return path.join(runPath, 'caller');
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

function frontmatterName(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') {
    return undefined;
  }
  const end = lines.indexOf('---', 1);
  if (end === -1) {
    return undefined;
  }
  for (const line of lines.slice(1, end)) {
    const match = /^name:\s*(.+)$/.exec(line);
    if (match) {
      return match[1].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  return undefined;
}

async function validateSkills(
  dir: string,
): Promise<{name: string; source: string}[]> {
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
  const skills: {name: string; source: string}[] = [];
  for (const name of names) {
    const source = path.join(dir, name);
    if ((await stat(source)).isDirectory()) {
      skills.push({name, source});
    }
  }
  if (skills.length === 0) {
    throw new Error(
      `${SKILLS_FIELD} has no skills (expected <name>/SKILL.md folders)`,
    );
  }
  for (const {name, source} of skills) {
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
    const found = frontmatterName(await readFile(skillFile, 'utf8'));
    if (found !== name) {
      throw new Error(
        `${SKILLS_FIELD}: ${name}/SKILL.md frontmatter name is ${found ?? 'missing'}, expected ${name}`,
      );
    }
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
  const dir = callerDir(runPath);
  await mkdir(dir, {recursive: true});
  if (prompt) {
    await writeFile(path.join(dir, 'system-prompt.md'), prompt);
  }
  if (skills) {
    const pluginPath = path.join(dir, 'plugin');
    await mkdir(path.join(pluginPath, '.claude-plugin'), {recursive: true});
    await writeFile(
      path.join(pluginPath, '.claude-plugin', 'plugin.json'),
      JSON.stringify({name: CALLER_PLUGIN_NAME}, null, 2) + '\n',
    );
    for (const {name, source} of skills) {
      await cp(source, path.join(pluginPath, 'skills', name), {
        recursive: true,
        dereference: true,
      });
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
    const entries = await readCopy(pluginPath, () =>
      readdir(skillsPath, {withFileTypes: true}),
    );
    const skills = entries
      .filter(entry => entry.isDirectory())
      .map(entry => `${CALLER_PLUGIN_NAME}:${entry.name}`)
      .sort();
    files.plugin = {path: pluginPath, skills};
  }
  return files;
}
