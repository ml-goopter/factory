import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  CALLER_PLUGIN_NAME,
  MAX_SYSTEM_PROMPT_BYTES,
  callerDir,
  copyCallerFiles,
  loadCallerFiles,
  validateCallerFiles,
} from '../src/caller-files.js';
import type {PipelineRequest} from '../src/contracts.js';

const PROMPT = 'You are the caller prompt.\n';

function requestWith(
  implementation: PipelineRequest['implementation'],
): PipelineRequest {
  return {
    task: {
      id: 't1',
      title: 'Title',
      goal: 'Goal',
      acceptanceCriteria: ['works'],
      scope: {include: ['src/**']},
    },
    repo: {path: '/tmp/repo', baseRef: 'main'},
    limits: {},
    ...(implementation ? {implementation} : {}),
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'factory-caller-'));
}

async function writeSkill(
  skillsDir: string,
  folder: string,
  content: string,
): Promise<void> {
  await mkdir(path.join(skillsDir, folder), {recursive: true});
  await writeFile(path.join(skillsDir, folder, 'SKILL.md'), content);
}

function skillText(name: string): string {
  return `---\nname: ${name}\ndescription: Says hello\n---\n\nSay hello.\n`;
}

async function fixture(): Promise<{
  root: string;
  promptFile: string;
  skillsDir: string;
  runPath: string;
}> {
  const root = await tempDir();
  const promptFile = path.join(root, 'prompt.md');
  await writeFile(promptFile, PROMPT);
  const skillsDir = path.join(root, 'skills');
  await writeSkill(skillsDir, 'greet', skillText('greet'));
  await mkdir(path.join(skillsDir, 'greet', 'scripts'));
  await writeFile(path.join(skillsDir, 'greet', 'scripts', 'run.sh'), 'echo');
  await writeFile(path.join(skillsDir, 'README.md'), '# skills\n');
  await mkdir(path.join(skillsDir, '.git'));
  await writeFile(path.join(skillsDir, '.git', 'HEAD'), 'ref\n');
  const runPath = path.join(root, 'run');
  await mkdir(runPath);
  return {root, promptFile, skillsDir, runPath};
}

void test('constants', () => {
  assert.equal(CALLER_PLUGIN_NAME, 'caller');
  assert.equal(MAX_SYSTEM_PROMPT_BYTES, 65536);
  assert.equal(callerDir('/r/run1'), '/r/run1/caller');
});

void test('copies the prompt and skills and loads them back', async () => {
  const {promptFile, skillsDir, runPath} = await fixture();
  const request = requestWith({systemPromptFile: promptFile, skillsDir});
  await copyCallerFiles(request, runPath);

  const caller = path.join(runPath, 'caller');
  assert.deepEqual(
    await readFile(path.join(caller, 'system-prompt.md')),
    await readFile(promptFile),
  );
  assert.deepEqual(
    JSON.parse(
      await readFile(
        path.join(caller, 'plugin', '.claude-plugin', 'plugin.json'),
        'utf8',
      ),
    ),
    {name: 'caller'},
  );
  assert.equal(
    await readFile(
      path.join(caller, 'plugin', 'skills', 'greet', 'SKILL.md'),
      'utf8',
    ),
    skillText('greet'),
  );
  assert.equal(
    await readFile(
      path.join(caller, 'plugin', 'skills', 'greet', 'scripts', 'run.sh'),
      'utf8',
    ),
    'echo',
  );
  assert.equal(
    existsSync(path.join(caller, 'plugin', 'skills', 'README.md')),
    false,
  );
  assert.equal(
    existsSync(path.join(caller, 'plugin', 'skills', '.git')),
    false,
  );

  const expected = {
    systemPrompt: PROMPT,
    plugin: {path: path.join(caller, 'plugin'), skills: ['caller:greet']},
  };
  assert.deepEqual(await loadCallerFiles(request, runPath), expected);

  await rm(promptFile);
  await rm(skillsDir, {recursive: true});
  assert.deepEqual(await loadCallerFiles(request, runPath), expected);
});

void test('skills are listed sorted', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(skillsDir, 'alpha', skillText('alpha'));
  await writeSkill(skillsDir, 'zeta-2', skillText('"zeta-2"'));
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.deepEqual(loaded?.plugin?.skills, [
    'caller:alpha',
    'caller:greet',
    'caller:zeta-2',
  ]);
});

void test('skills only leaves the system prompt absent', async () => {
  const {skillsDir, runPath} = await fixture();
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.equal(loaded !== undefined && 'systemPrompt' in loaded, false);
  assert.deepEqual(loaded?.plugin?.skills, ['caller:greet']);
  assert.equal(
    existsSync(path.join(runPath, 'caller', 'system-prompt.md')),
    false,
  );
});

void test('prompt only leaves the plugin absent', async () => {
  const {promptFile, runPath} = await fixture();
  const request = requestWith({systemPromptFile: promptFile});
  await copyCallerFiles(request, runPath);
  assert.deepEqual(await loadCallerFiles(request, runPath), {
    systemPrompt: PROMPT,
  });
});

void test('neither path does nothing and loads undefined', async () => {
  const {runPath} = await fixture();
  for (const request of [requestWith(undefined), requestWith({})]) {
    await validateCallerFiles(request);
    await copyCallerFiles(request, runPath);
    assert.equal(existsSync(path.join(runPath, 'caller')), false);
    assert.equal(await loadCallerFiles(request, runPath), undefined);
  }
});

void test('a missing prompt copy is refused on load', async () => {
  const {promptFile, skillsDir, runPath} = await fixture();
  const request = requestWith({systemPromptFile: promptFile, skillsDir});
  await copyCallerFiles(request, runPath);
  const copy = path.join(runPath, 'caller', 'system-prompt.md');
  await rm(copy);
  await assert.rejects(loadCallerFiles(request, runPath), {
    message: `Run copy missing: ${copy}`,
  });
});

void test('a missing plugin copy is refused on load', async () => {
  const {skillsDir, runPath} = await fixture();
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const copy = path.join(runPath, 'caller', 'plugin');
  await rm(copy, {recursive: true});
  await assert.rejects(loadCallerFiles(request, runPath), {
    message: `Run copy missing: ${copy}`,
  });
});

void test('validateCallerFiles creates no folder', async () => {
  const {promptFile, skillsDir, runPath} = await fixture();
  await validateCallerFiles(
    requestWith({systemPromptFile: promptFile, skillsDir}),
  );
  assert.equal(existsSync(path.join(runPath, 'caller')), false);
});

void test('a prompt of exactly 65536 bytes is accepted', async () => {
  const {root, runPath} = await fixture();
  const promptFile = path.join(root, 'big.md');
  await writeFile(promptFile, 'a'.repeat(65536));
  const request = requestWith({systemPromptFile: promptFile});
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.equal(loaded?.systemPrompt?.length, 65536);
});

interface Refusal {
  name: string;
  setup: (f: {root: string; promptFile: string; skillsDir: string}) => Promise<{
    implementation: NonNullable<PipelineRequest['implementation']>;
    message: string;
  }>;
}

const refusals: Refusal[] = [
  {
    name: 'relative prompt path',
    setup: async ({skillsDir}) => ({
      implementation: {systemPromptFile: 'prompt.md', skillsDir},
      message: 'implementation.systemPromptFile must be absolute',
    }),
  },
  {
    name: 'missing prompt file',
    setup: async ({root, skillsDir}) => {
      const p = path.join(root, 'nope.md');
      return {
        implementation: {systemPromptFile: p, skillsDir},
        message: `implementation.systemPromptFile not found: ${p}`,
      };
    },
  },
  {
    name: 'directory as prompt file',
    setup: async ({root, skillsDir}) => ({
      implementation: {systemPromptFile: root, skillsDir},
      message: `implementation.systemPromptFile is not a file: ${root}`,
    }),
  },
  {
    name: 'symlink to a directory as prompt file',
    setup: async ({root, skillsDir}) => {
      const p = path.join(root, 'link.md');
      await symlink(skillsDir, p);
      return {
        implementation: {systemPromptFile: p, skillsDir},
        message: `implementation.systemPromptFile is not a file: ${p}`,
      };
    },
  },
  {
    name: '65537-byte prompt',
    setup: async ({root, skillsDir}) => {
      const p = path.join(root, 'huge.md');
      await writeFile(p, 'a'.repeat(65537));
      return {
        implementation: {systemPromptFile: p, skillsDir},
        message: 'implementation.systemPromptFile is larger than 65536 bytes',
      };
    },
  },
  {
    name: 'blank prompt',
    setup: async ({root, skillsDir}) => {
      const p = path.join(root, 'blank.md');
      await writeFile(p, '  \n');
      return {
        implementation: {systemPromptFile: p, skillsDir},
        message: 'implementation.systemPromptFile is empty',
      };
    },
  },
  {
    name: 'invalid UTF-8 prompt',
    setup: async ({root, skillsDir}) => {
      const p = path.join(root, 'bad.md');
      await writeFile(p, Buffer.from([0xff, 0xfe]));
      return {
        implementation: {systemPromptFile: p, skillsDir},
        message: 'implementation.systemPromptFile is not valid UTF-8',
      };
    },
  },
  {
    name: 'relative skills path',
    setup: async ({promptFile}) => ({
      implementation: {systemPromptFile: promptFile, skillsDir: 'skills'},
      message: 'implementation.skillsDir must be absolute',
    }),
  },
  {
    name: 'missing skills dir',
    setup: async ({root, promptFile}) => {
      const p = path.join(root, 'nope');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir: p},
        message: `implementation.skillsDir not found: ${p}`,
      };
    },
  },
  {
    name: 'file as skills dir',
    setup: async ({promptFile}) => ({
      implementation: {systemPromptFile: promptFile, skillsDir: promptFile},
      message: `implementation.skillsDir is not a directory: ${promptFile}`,
    }),
  },
  {
    name: 'empty skills dir',
    setup: async ({root, promptFile}) => {
      const p = path.join(root, 'empty');
      await mkdir(p);
      return {
        implementation: {systemPromptFile: promptFile, skillsDir: p},
        message:
          'implementation.skillsDir has no skills (expected <name>/SKILL.md folders)',
      };
    },
  },
  {
    name: 'skills dir with only README.md',
    setup: async ({root, promptFile}) => {
      const p = path.join(root, 'readme-only');
      await mkdir(p);
      await writeFile(path.join(p, 'README.md'), '# x\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir: p},
        message:
          'implementation.skillsDir has no skills (expected <name>/SKILL.md folders)',
      };
    },
  },
  {
    name: 'uppercase skill folder',
    setup: async ({root, promptFile}) => {
      const p = path.join(root, 'upper');
      await writeSkill(p, 'Greet', skillText('Greet'));
      return {
        implementation: {systemPromptFile: promptFile, skillsDir: p},
        message:
          'implementation.skillsDir: Greet is not a valid skill name (lowercase letters, digits and hyphens, at most 64 characters)',
      };
    },
  },
  {
    name: 'skill folder without SKILL.md',
    setup: async ({promptFile, skillsDir}) => {
      await mkdir(path.join(skillsDir, 'empty-skill'));
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: 'implementation.skillsDir: empty-skill has no SKILL.md',
      };
    },
  },
  {
    name: 'frontmatter name differs from folder',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'dir-name', skillText('front-name'));
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: dir-name/SKILL.md frontmatter name is front-name, expected dir-name',
      };
    },
  },
  {
    name: 'frontmatter without name',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'nameless',
        '---\ndescription: x\n---\n\nbody\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: nameless/SKILL.md frontmatter name is missing, expected nameless',
      };
    },
  },
  {
    name: 'plugin root as skills dir',
    setup: async ({root, promptFile}) => {
      const p = path.join(root, 'plugin-root');
      await writeSkill(path.join(p, 'skills'), 'greet', skillText('greet'));
      return {
        implementation: {systemPromptFile: promptFile, skillsDir: p},
        message: 'implementation.skillsDir: skills has no SKILL.md',
      };
    },
  },
];

for (const refusal of refusals) {
  void test(`refuses ${refusal.name}`, async () => {
    const f = await fixture();
    const {implementation, message} = await refusal.setup(f);
    const request = requestWith(implementation);
    await assert.rejects(validateCallerFiles(request), {message});
    await assert.rejects(copyCallerFiles(request, f.runPath), {message});
    assert.equal(existsSync(path.join(f.runPath, 'caller')), false);
  });
}
