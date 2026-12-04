import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  CALLER_PLUGIN_NAME,
  MAX_SKILLS_BYTES,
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
  assert.equal(MAX_SKILLS_BYTES, 10485760);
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
  await rm(path.join(runPath, 'caller', 'plugin'), {recursive: true});
  const copy = path.join(runPath, 'caller', 'plugin', 'skills');
  await assert.rejects(loadCallerFiles(request, runPath), {
    message: `Run copy missing: ${copy}`,
  });
});

void test('a copied skill without SKILL.md is refused on load', async () => {
  const {skillsDir, runPath} = await fixture();
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const copy = path.join(
    runPath,
    'caller',
    'plugin',
    'skills',
    'greet',
    'SKILL.md',
  );
  await rm(copy);
  await assert.rejects(loadCallerFiles(request, runPath), {
    message: `Run copy missing: ${copy}`,
  });
});

void test('a link inside a skill that stays in its folder is copied as content', async () => {
  const {skillsDir, runPath} = await fixture();
  await symlink(
    path.join(skillsDir, 'greet', 'scripts', 'run.sh'),
    path.join(skillsDir, 'greet', 'alias.sh'),
  );
  await copyCallerFiles(requestWith({skillsDir}), runPath);
  assert.equal(
    await readFile(
      path.join(runPath, 'caller', 'plugin', 'skills', 'greet', 'alias.sh'),
      'utf8',
    ),
    'echo',
  );
});

void test('a file named ..foo with a link to it inside its folder is copied', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeFile(path.join(skillsDir, 'greet', '..foo'), 'dots');
  await symlink(
    path.join(skillsDir, 'greet', '..foo'),
    path.join(skillsDir, 'greet', 'alias'),
  );
  await copyCallerFiles(requestWith({skillsDir}), runPath);
  assert.equal(
    await readFile(
      path.join(runPath, 'caller', 'plugin', 'skills', 'greet', 'alias'),
      'utf8',
    ),
    'dots',
  );
});

void test('the copy lists its skills in skills.json', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(skillsDir, 'alpha', skillText('alpha'));
  await copyCallerFiles(requestWith({skillsDir}), runPath);
  assert.deepEqual(
    JSON.parse(
      await readFile(path.join(runPath, 'caller', 'skills.json'), 'utf8'),
    ),
    ['alpha', 'greet'],
  );
});

void test('a listed skill whose copied folder is gone is refused on load', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(skillsDir, 'alpha', skillText('alpha'));
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const copy = path.join(runPath, 'caller', 'plugin', 'skills', 'alpha');
  await rm(copy, {recursive: true});
  await assert.rejects(loadCallerFiles(request, runPath), {
    message: `Run copy missing: ${copy}`,
  });
});

void test('a copy without skills.json loads the folders present', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(skillsDir, 'alpha', skillText('alpha'));
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  await rm(path.join(runPath, 'caller', 'skills.json'));
  await rm(path.join(runPath, 'caller', 'plugin', 'skills', 'alpha'), {
    recursive: true,
  });
  const loaded = await loadCallerFiles(request, runPath);
  assert.deepEqual(loaded?.plugin?.skills, ['caller:greet']);
});

void test('a SKILL.md with a byte order mark is accepted', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(skillsDir, 'bom', '\ufeff' + skillText('bom'));
  const request = requestWith({skillsDir});
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.deepEqual(loaded?.plugin?.skills, ['caller:bom', 'caller:greet']);
});

void test('a skill with only name and description passes, and body text naming the keys is fine', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(
    skillsDir,
    'plain',
    '---\nname: plain\ndescription: Mentions hooks\n---\n\nhooks: not frontmatter\nagent: body\n',
  );
  const request = requestWith({skillsDir});
  await validateCallerFiles(request);
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.deepEqual(loaded?.plugin?.skills, ['caller:greet', 'caller:plain']);
});

void test('a skill with every allowed key, a multi-line description and comments passes', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeSkill(
    skillsDir,
    'full',
    [
      '---',
      '# a comment',
      'name: full',
      'description: >',
      '  First line',
      '  second line',
      '',
      'license: MIT',
      "'version': 1.0.0",
      'argument-hint: <file>',
      'when_to_use: always',
      '---',
      'body',
    ].join('\n'),
  );
  const request = requestWith({skillsDir});
  await validateCallerFiles(request);
  await copyCallerFiles(request, runPath);
  const loaded = await loadCallerFiles(request, runPath);
  assert.deepEqual(loaded?.plugin?.skills, ['caller:full', 'caller:greet']);
});

void test('a skill linked to the run folder is refused without leftovers', async () => {
  const {skillsDir, runPath} = await fixture();
  await writeFile(path.join(runPath, 'SKILL.md'), skillText('run-link'));
  await symlink(runPath, path.join(skillsDir, 'run-link'));
  await assert.rejects(copyCallerFiles(requestWith({skillsDir}), runPath), {
    message:
      'implementation.skillsDir: run-link could not be copied: ERR_FS_CP_EINVAL',
  });
  assert.deepEqual(await readdir(runPath), ['SKILL.md']);
});

void test('an existing caller folder is not replaced', async () => {
  const {skillsDir, runPath} = await fixture();
  await mkdir(path.join(runPath, 'caller', 'keep'), {recursive: true});
  await assert.rejects(copyCallerFiles(requestWith({skillsDir}), runPath), {
    message: `Run copy exists: ${path.join(runPath, 'caller')}`,
  });
  assert.deepEqual(await readdir(runPath), ['caller']);
  assert.deepEqual(await readdir(path.join(runPath, 'caller')), ['keep']);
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
  {
    name: 'broken link inside a skill',
    setup: async ({promptFile, skillsDir}) => {
      await symlink(
        path.join(skillsDir, 'greet', 'gone'),
        path.join(skillsDir, 'greet', 'dangling'),
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: 'implementation.skillsDir: greet could not be copied: ENOENT',
      };
    },
  },
  {
    name: 'broken link at the top of the skills folder',
    setup: async ({root, promptFile, skillsDir}) => {
      await symlink(path.join(root, 'gone'), path.join(skillsDir, 'dangling'));
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: dangling could not be copied: ENOENT',
      };
    },
  },
  {
    name: 'link cycle inside a skill',
    setup: async ({promptFile, skillsDir}) => {
      await symlink(
        path.join(skillsDir, 'greet'),
        path.join(skillsDir, 'greet', 'scripts', 'up'),
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: 'implementation.skillsDir: greet could not be copied: ELOOP',
      };
    },
  },
  {
    name: 'unreadable file inside a skill',
    setup: async ({promptFile, skillsDir}) => {
      await chmod(path.join(skillsDir, 'greet', 'scripts', 'run.sh'), 0o000);
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: 'implementation.skillsDir: greet could not be copied: EACCES',
      };
    },
  },
  {
    name: 'link inside a skill pointing outside its folder',
    setup: async ({promptFile, skillsDir}) => {
      await symlink(
        promptFile,
        path.join(skillsDir, 'greet', 'scripts', 'out'),
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: `implementation.skillsDir: greet links outside its folder: ${path.join('scripts', 'out')}`,
      };
    },
  },
  {
    name: 'skills larger than 10 MiB in total',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'big', skillText('big'));
      const half = 5 * 1024 * 1024;
      await writeFile(path.join(skillsDir, 'big', 'a.bin'), Buffer.alloc(half));
      await writeFile(
        path.join(skillsDir, 'greet', 'b.bin'),
        Buffer.alloc(half),
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: 'implementation.skillsDir is larger than 10485760 bytes',
      };
    },
  },
  ...(['allowed-tools', 'context', 'agent', 'hooks'] as const).map(key => ({
    name: `a skill that sets ${key}`,
    setup: async ({
      promptFile,
      skillsDir,
    }: {
      promptFile: string;
      skillsDir: string;
    }) => {
      await writeSkill(
        skillsDir,
        'wide',
        `---\nname: wide\ndescription: x\n${key}: value\n---\n\nbody\n`,
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message: `implementation.skillsDir: wide/SKILL.md sets ${key}, which factory does not allow`,
      };
    },
  })),
  {
    name: 'a skill with a byte order mark that sets hooks',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        '\ufeff---\r\nname: wide\r\nhooks:\r\n  PreToolUse: []\r\n---\r\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets hooks, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that sets a double-quoted allowed-tools',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        '---\nname: wide\n"allowed-tools": Edit Write\n---\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets allowed-tools, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that sets a single-quoted context',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        "---\nname: wide\n'context' : fork\n---\n",
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets context, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that sets Hooks with a capital',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'wide', '---\nname: wide\nHooks: x\n---\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets Hooks, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that sets a double-quoted hooks',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'wide', '---\nname: wide\n"hooks": x\n---\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets hooks, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill with a flow mapping line',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'wide', '---\nname: wide\n{hooks: x}\n---\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets {hooks: x}, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill with a complex key',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        '---\nname: wide\n? hooks\n: x\n---\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets ? hooks, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that sets an unknown key',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        '---\nname: wide\nmodel: opus\n---\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets model, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill with a top-level list item',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'wide', '---\nname: wide\n- hooks\n---\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets - hooks, which factory does not allow',
      };
    },
  },
  {
    name: 'a skill that hides a key behind a bare carriage return',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(
        skillsDir,
        'wide',
        '---\nname: wide\ndescription: y\rallowed-tools: Edit\n---\n',
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md sets allowed-tools, which factory does not allow',
      };
    },
  },
  ...['\u0085', '\u2028', '\u2029'].map(mark => ({
    name: `a skill with a U+${mark.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()} line break`,
    setup: async ({
      promptFile,
      skillsDir,
    }: {
      promptFile: string;
      skillsDir: string;
    }) => {
      await writeSkill(
        skillsDir,
        'wide',
        `---\nname: wide\ndescription: y${mark}allowed-tools: Edit\n---\n`,
      );
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: wide/SKILL.md has an unsupported line break',
      };
    },
  })),
  {
    name: 'empty frontmatter name',
    setup: async ({promptFile, skillsDir}) => {
      await writeSkill(skillsDir, 'blank-name', '---\nname:  \n---\n');
      return {
        implementation: {systemPromptFile: promptFile, skillsDir},
        message:
          'implementation.skillsDir: blank-name/SKILL.md frontmatter name is missing, expected blank-name',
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
    assert.deepEqual(await readdir(f.runPath), []);
  });
}
