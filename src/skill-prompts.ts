import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {GetPromptResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';

// build/src/skill-prompts.js -> <package>/skills
export const SKILLS_DIR = fileURLToPath(
  new URL('../../skills/', import.meta.url),
);

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** The SKILL.md text without its leading `---` frontmatter block. */
export function stripFrontmatter(text: string): string {
  return text.replace(FRONTMATTER, '').replace(/^(?:[ \t]*\r?\n)+/, '');
}

export async function readSkillBody(
  name: string,
  skillsDir = SKILLS_DIR,
): Promise<string> {
  const text = await readFile(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
  return stripFrontmatter(text);
}

/** The skill body followed by the labelled argument, when one is given. */
export function skillPromptText(body: string, argument?: string): string {
  const arg = argument?.trim();
  return arg ? `${body.trimEnd()}\n\nARGUMENTS: ${arg}\n` : body;
}

async function skillPrompt(
  name: string,
  argument: string | undefined,
): Promise<GetPromptResult> {
  const body = await readSkillBody(name);
  return {
    messages: [
      {
        role: 'user',
        content: {type: 'text', text: skillPromptText(body, argument)},
      },
    ],
  };
}

/** Serve the factory skills as MCP prompts for clients without skill support. */
export function registerSkillPrompts(server: McpServer): void {
  server.registerPrompt(
    'factory-implement',
    {
      description:
        "Hand a code change in the current repo to factory: draft the task, start the run on the user's yes, watch it and report the result. The factory-implement skill as a prompt.",
      argsSchema: {
        request: z.string().describe('The change to make, in plain words.'),
      },
    },
    ({request}) => skillPrompt('factory-implement', request),
  );

  server.registerPrompt(
    'factory-runs',
    {
      description:
        'List factory runs, show one run, or cancel or resume a run. The factory-runs skill as a prompt.',
      argsSchema: {
        args: z
          .string()
          .optional()
          .describe(
            'Empty to list runs, or "<runId>", "cancel <runId>", "resume <runId> [answer]".',
          ),
      },
    },
    ({args}) => skillPrompt('factory-runs', args),
  );
}
