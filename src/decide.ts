import {blocksApproval} from './contracts.js';
import type {
  Finding,
  FindingLedger,
  ImplementationResponse,
  PipelineOutcome,
  ReviewAgentOutput,
  ReviewResponse,
  Severity,
} from './contracts.js';

export function emptyLedger(): FindingLedger {
  return {open: [], nits: [], nextId: 1};
}

export function applyReview(
  ledger: FindingLedger,
  output: ReviewAgentOutput,
): {ledger: FindingLedger; response: ReviewResponse} {
  const unresolved = new Set(
    output.priorStatus
      .filter(s => s.status === 'unresolved')
      .map(s => s.findingId),
  );
  const closed = new Set(
    output.priorStatus
      .filter(s => s.status === 'resolved' || s.status === 'withdrawn')
      .map(s => s.findingId)
      .filter(id => !unresolved.has(id)),
  );
  let nextId = ledger.nextId;
  const findings: Finding[] = output.findings.map(f => ({
    id: `F${nextId++}`,
    ...f,
  }));
  const open = [
    ...ledger.open.filter(f => !closed.has(f.id)),
    ...findings.filter(blocksApproval),
  ];
  const nits = [...ledger.nits, ...findings.filter(f => !blocksApproval(f))];
  return {
    ledger: {open, nits, nextId},
    response: {
      findings,
      priorStatus: output.priorStatus,
      strengths: output.strengths,
      declinedToJudge: output.declinedToJudge,
    },
  };
}

const SEVERITY_ORDER: Severity[] = ['critical', 'important', 'minor'];

export function bySeverity<T extends {severity: Severity}>(findings: T[]): T[] {
  return SEVERITY_ORDER.flatMap(severity =>
    findings.filter(finding => finding.severity === severity),
  );
}

function location(finding: Finding): string {
  return finding.line === undefined
    ? finding.file
    : `${finding.file}:${finding.line}`;
}

export function findingBlockers(open: Finding[]): string[] {
  return bySeverity(open.filter(blocksApproval)).map(
    finding =>
      `${finding.id} (${finding.severity}) ${location(finding)}: ${finding.claim}`,
  );
}

export type Decision =
  | {kind: 'approve'}
  | {kind: 'next_round'}
  | {
      kind: 'stop';
      outcome: Exclude<PipelineOutcome, 'approved' | 'max_rounds'>;
      reason?: string;
    };

export const NO_PROGRESS =
  'No progress: the last two check attempts failed the same checks with the same changes';

export function decide(input: {
  implementationStatus: ImplementationResponse['status'];
  staticPassed: boolean;
  openFindings: Pick<Finding, 'severity'>[];
  spentUsd: number;
  maxBudgetUsd?: number;
  noProgress?: boolean;
}): Decision {
  if (input.implementationStatus === 'blocked') {
    return {kind: 'stop', outcome: 'blocked'};
  }
  if (input.staticPassed && !input.openFindings.some(blocksApproval)) {
    return {kind: 'approve'};
  }
  if (!input.staticPassed && input.noProgress) {
    return {kind: 'stop', outcome: 'blocked', reason: NO_PROGRESS};
  }
  if (
    input.maxBudgetUsd !== undefined &&
    input.spentUsd >= input.maxBudgetUsd
  ) {
    return {kind: 'stop', outcome: 'budget_exceeded'};
  }
  return {kind: 'next_round'};
}
