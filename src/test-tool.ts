import {createSdkMcpServer, tool} from '@anthropic-ai/claude-agent-sdk';
import type {McpSdkServerConfigWithInstance} from '@anthropic-ai/claude-agent-sdk';
import {z} from 'zod';

import type {AgentTestRun, Task, TestSpec} from './contracts.js';
import {collectChangeSet, git} from './git.js';
import {runShell} from './shell.js';
import {keepWorktree, tail} from './static-check.js';
import type {SnapshotRecorder} from './static-check.js';
import {
  DEFAULT_TEST_TIMEOUT_MS,
  MAX_SUITES,
  fillTestCommand,
  validateSuites,
} from './test-spec.js';

export const RUN_TESTS_TOOL = 'mcp__factory_tests__run_tests';

const DEFAULT_LIMIT = 10;
const LIMIT_REACHED = 'Test run limit reached for this round';
const IN_PROGRESS = 'A test run is already in progress';
const TOOL_TIMEOUT_MARGIN_MS = 60000;

export interface TestRunResult {
  exitCode: number;
  passed: boolean;
  outputTail: string;
  durationMs: number;
}

export interface TestRunner {
  timeoutMs: number;
  run(suites: string[]): Promise<TestRunResult | {error: string}>;
}

export function createTestRunner(opts: {
  spec: TestSpec;
  worktreePath: string;
  baseRef: string;
  scope: Task['scope'];
  env: Record<string, string>;
  record: (run: AgentTestRun) => Promise<void>;
  snapshot?: SnapshotRecorder;
  limit?: number;
}): TestRunner {
  const {spec, worktreePath} = opts;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const env = opts.env;
  let calls = 0;
  let running = false;

  async function execute(suites: string[]): Promise<TestRunResult> {
    const at = new Date().toISOString();
    const changes = await collectChangeSet(
      worktreePath,
      opts.baseRef,
      opts.scope,
    );
    const {result, changed} = await keepWorktree(
      worktreePath,
      () =>
        runShell(fillTestCommand(spec, suites), {
          cwd: worktreePath,
          env,
          timeoutMs,
        }),
      opts.snapshot,
    );
    await git(worktreePath, ['reset', '-q']);
    const output = tail(result.output);
    const outputTail =
      changed.length > 0
        ? `Test command changed the worktree (reverted): ${changed.join(', ')}\n${output}`
        : output;
    await opts.record({
      suites,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      changedFiles: changes.files.map(file => file.path),
      outputTail,
      at,
    });
    return {
      exitCode: result.exitCode,
      passed: result.exitCode === 0,
      outputTail,
      durationMs: result.durationMs,
    };
  }

  return {
    timeoutMs,
    async run(suites) {
      const valid = validateSuites(spec, suites);
      if (!valid.ok) {
        return {error: valid.error};
      }
      if (running) {
        return {error: IN_PROGRESS};
      }
      if (calls >= limit) {
        return {error: LIMIT_REACHED};
      }
      calls += 1;
      running = true;
      try {
        return await execute(suites);
      } finally {
        running = false;
      }
    },
  };
}

export function testToolServer(
  runner: TestRunner,
): McpSdkServerConfigWithInstance {
  const runTests = tool(
    'run_tests',
    "Run the repo's tests for the named suites outside the sandbox. Returns the exit code, whether they passed, the output tail and the duration.",
    {suites: z.array(z.string()).min(1).max(MAX_SUITES)},
    async ({suites}) => {
      const result = await runner.run(suites);
      if ('error' in result) {
        return {content: [{type: 'text', text: result.error}], isError: true};
      }
      return {content: [{type: 'text', text: JSON.stringify(result)}]};
    },
  );
  return createSdkMcpServer({
    name: 'factory_tests',
    tools: [runTests],
    alwaysLoad: true,
    timeout: runner.timeoutMs + TOOL_TIMEOUT_MARGIN_MS,
  });
}
