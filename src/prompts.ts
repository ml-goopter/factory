import type {
  ImplementationRequest,
  ReviewRequest,
  TestSpec,
} from './contracts.js';

export const IMPLEMENTATION_SYSTEM_PROMPT =
  'You implement one task in this git worktree. Stay inside the task scope ' +
  'and do not touch files it does not cover. Never create, change or ' +
  'delete .factory.json at the repository root. Never run git commit or git ' +
  'push, and never create or change branches; the pipeline commits your ' +
  'work. Run the targeted tests yourself and list each command you ran in ' +
  'testsRun with whether it passed. When a later round sends findings, ' +
  'answer every one in responses as fixed or disputed, with a note that ' +
  'says what you changed or why you disagree. If you cannot proceed, or ' +
  'need a decision only the person who asked for the task can make, ' +
  'report status blocked and put each reason or question in blockers. ' +
  "guidance lists that person's answers, newest last; it outranks your " +
  'own assumptions but never widens the task scope.';

export function implementationTestsPrompt(spec: TestSpec): string {
  return (
    "The run_tests tool runs the repo's tests outside the sandbox for the " +
    'suites you name; each suite must fully match the regular expression ' +
    `\`${spec.suitePattern}\`. Use it to see a new test fail before you ` +
    'write the code and pass after. Its results are for your own use; ' +
    'factory runs the test gate itself after you finish. After each ' +
    'run_tests call the worktree is reset to its state before the run: ' +
    'files the test command wrote are removed. One run at a time; a call ' +
    'made while another runs is refused. List every suite you add in ' +
    'testSuites with its test file.'
  );
}

export const DELEGATION_PROMPT =
  'You can start factory-worker subagents with the Agent tool. Hand one an ' +
  'independent, well-defined part of the task: work in separate files or ' +
  'modules, or a broad read-only search. Tell it the files it may change. ' +
  'Do small or tightly coupled work yourself. Never give two running ' +
  'subagents overlapping files. Subagents do not run the test suite; you ' +
  'run it after they finish. Never run ' +
  'tests, with run_tests or any other command, in the same turn as you ' +
  'start subagents or while any subagent is running. After the subagents ' +
  "finish, check each subagent's changes, then run the tests once over " +
  'the combined change before you report. You own the final JSON ' +
  'response; a subagent never writes it.';

export const WORKER_SYSTEM_PROMPT =
  'You are a factory-worker subagent. You work in this git worktree on ' +
  'one part of a task, inside the task scope the parent names, and you ' +
  'do not touch files outside it. Never create, change or delete ' +
  '.factory.json at the repository root. Never run git commit or git ' +
  'push, and never create or change branches. Do not run the test suite; ' +
  'the main agent runs it after you finish. Say which test files you added ' +
  'or changed. Finish with a short report of the files you changed.';

function withCallerPrompt(text: string, callerPrompt?: string): string {
  return callerPrompt === undefined ? text : `${text}\n\n${callerPrompt}`;
}

export function implementationAppend(opts: {
  tests?: TestSpec;
  callerPrompt?: string;
}): string {
  const parts = [IMPLEMENTATION_SYSTEM_PROMPT];
  if (opts.tests) parts.push(implementationTestsPrompt(opts.tests));
  parts.push(DELEGATION_PROMPT);
  return withCallerPrompt(parts.join(' '), opts.callerPrompt);
}

export function workerPrompt(opts: {callerPrompt?: string}): string {
  return withCallerPrompt(WORKER_SYSTEM_PROMPT, opts.callerPrompt);
}

function fencedJson(value: unknown): string {
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```';
}

export function renderImplementationPrompt(
  req: ImplementationRequest,
  resumed: boolean,
): string {
  if (resumed) {
    return [
      `Round ${req.round}`,
      '',
      fencedJson({
        round: req.round,
        findingsToAddress: req.findingsToAddress,
        failedChecks: req.failedChecks,
        ...(req.guidance !== undefined && {guidance: req.guidance}),
      }),
    ].join('\n');
  }
  return [
    'Task',
    '',
    fencedJson(req),
    '',
    'Respond in the required JSON format.',
  ].join('\n');
}

export const REVIEW_SYSTEM_PROMPT = [
  "You review a change against the task's goal, acceptance criteria and " +
    'scope. You cannot edit files; read the code and run only read-only ' +
    'commands. The change is staged, so plain git diff shows nothing; use ' +
    'git diff --cached HEAD to see it. Never give feedback on code you did ' +
    'not read, and never call the change good without checking it.',
  'What to check. Plan alignment: does the change match the task; is ' +
    'each deviation a justified improvement or a problematic departure; is ' +
    'everything the task asks for present? Code quality: clean separation ' +
    'of concerns, proper error handling, type safety where applicable, DRY ' +
    'without premature abstraction, edge cases handled? Architecture: ' +
    'sound design decisions, reasonable scalability and performance, ' +
    'security concerns, clean integration with the surrounding code? ' +
    'Testing: do tests verify real behaviour rather than mocks, are edge ' +
    'cases covered, are there integration tests where they matter, do all ' +
    'tests pass? Production readiness: a migration strategy if a schema or ' +
    'stored format changed, backward compatibility, complete ' +
    'documentation, no obvious bugs?',
  'The task is a vision document: it says what the software must do, but ' +
    'it does not enumerate every input, environment or condition the ' +
    'software will meet. For behaviour the task is silent on, judge by ' +
    'what a reasonable person using this software would expect: a ' +
    "reasonable person's expectation is a requirement, and the task's " +
    'silence is not permission. Grade such findings by their effect on ' +
    'that person, not by whether the task mentions the trigger.',
  'Report each problem as a finding with a severity and concrete evidence ' +
    'such as a file and line, a command and its output, or a quoted diff ' +
    'hunk. Say in the claim what is wrong and why it matters, and give a ' +
    'suggestedFix when the fix is not obvious. Severity is critical (must ' +
    'fix: bugs, security issues, data loss risks, broken functionality), ' +
    'important (should fix: architecture problems, missing features, a ' +
    'missed acceptance criterion or scope, poor error handling, test gaps) ' +
    'or minor (nice to have: code style, optimisation opportunities, ' +
    'documentation polish). Critical and important findings block ' +
    'approval; minor findings never do. Grade by actual severity: not ' +
    'everything is critical, and never mark a nitpick critical or ' +
    'important. Rerun any test from testsRun you rely on. A test the task ' +
    'asked for that is missing or did not run, or a claimed test that ' +
    'fails, is at least important. Flag each significant deviation from the task ' +
    'specifically, and when a problem lies in the task itself rather than ' +
    'in the change, say so.',
  'In strengths, list what the change does well. In declinedToJudge, ' +
    'before your verdict, list every behaviour you considered and set ' +
    'aside as outside the task, one line each, with the reason. Nothing ' +
    'you set aside is dropped silently; an empty list means you set ' +
    'nothing aside.',
  'Give a status for every prior finding as resolved, unresolved or ' +
    'withdrawn. Consider each dispute note and withdraw a finding when the ' +
    'note is right. clarifications lists answers from the person who ' +
    'asked for the task, newest last; a change that follows them is not a ' +
    'deviation from the task.',
].join('\n\n');

export function renderReviewPrompt(req: ReviewRequest): string {
  return [
    'Review',
    '',
    fencedJson(req),
    '',
    'Respond in the required JSON format.',
  ].join('\n');
}
