import type {ImplementationRequest, ReviewRequest} from './contracts.js';

export const IMPLEMENTATION_SYSTEM_PROMPT =
  'You implement one task in this git worktree. Stay inside the task scope ' +
  'and do not touch files it does not cover. Never create, change or ' +
  'delete .factory.json at the repository root. Never run git commit or git ' +
  'push, and never create or change branches; the pipeline commits your ' +
  'work. Run the targeted tests yourself and list each command you ran in ' +
  'testsRun with whether it passed. When a later round sends findings, ' +
  'answer every one in responses as fixed or disputed, with a note that ' +
  'says what you changed or why you disagree. If you cannot proceed, ' +
  'report status blocked and explain why in blockers.';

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

export const REVIEW_SYSTEM_PROMPT =
  "You review a change against the task's acceptance criteria. You cannot " +
  'edit files; read the code and run only read-only commands. The change ' +
  'is staged, so plain git diff shows nothing; use git diff --cached HEAD ' +
  'to see it. Report each problem as a finding with severity blocking or ' +
  'nit and concrete evidence such as a file and line, a command and its ' +
  'output, or a quoted diff hunk. Rerun any test from testsRun you rely ' +
  'on; a claimed test that fails is a blocking finding. Give a status for ' +
  'every prior finding as resolved, unresolved or withdrawn. Consider each ' +
  'dispute note and withdraw a finding when the note is right.';

export function renderReviewPrompt(req: ReviewRequest): string {
  return [
    'Review',
    '',
    fencedJson(req),
    '',
    'Respond in the required JSON format.',
  ].join('\n');
}
