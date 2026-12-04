import type {
  Finding,
  FindingLedger,
  ImplementationResponse,
  PipelineOutcome,
  ReviewAgentOutput,
  ReviewResponse,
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
    ...findings.filter(f => f.severity === 'blocking'),
  ];
  const nits = [...ledger.nits, ...findings.filter(f => f.severity === 'nit')];
  return {
    ledger: {open, nits, nextId},
    response: {findings, priorStatus: output.priorStatus},
  };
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
  openBlocking: number;
  spentUsd: number;
  maxBudgetUsd?: number;
  noProgress?: boolean;
}): Decision {
  if (input.implementationStatus === 'blocked') {
    return {kind: 'stop', outcome: 'blocked'};
  }
  if (input.staticPassed && input.openBlocking === 0) {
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
