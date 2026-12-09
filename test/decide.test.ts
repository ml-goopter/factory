import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {NewFinding, ReviewAgentOutput} from '../src/contracts.js';
import {
  applyReview,
  bySeverity,
  decide,
  emptyLedger,
  findingBlockers,
} from '../src/decide.js';

function finding(
  claim: string,
  severity: NewFinding['severity'] = 'important',
): NewFinding {
  return {
    severity,
    category: 'correctness',
    file: 'src/a.ts',
    line: 3,
    claim,
    evidence: `evidence for ${claim}`,
  };
}

function review(
  findings: NewFinding[],
  priorStatus: ReviewAgentOutput['priorStatus'] = [],
): ReviewAgentOutput {
  return {findings, priorStatus, strengths: [], declinedToJudge: []};
}

const baseDecideInput = {
  implementationStatus: 'complete' as const,
  staticPassed: true,
  openFindings: [],
  spentUsd: 0,
};

void test('emptyLedger starts with no findings and id 1', () => {
  assert.deepEqual(emptyLedger(), {open: [], nits: [], nextId: 1});
});

void test('ids continue across reviews', () => {
  const first = applyReview(
    emptyLedger(),
    review([finding('a'), finding('b')]),
  );
  assert.deepEqual(
    first.response.findings.map(f => f.id),
    ['F1', 'F2'],
  );
  assert.equal(first.ledger.nextId, 3);
  const second = applyReview(first.ledger, review([finding('c')]));
  assert.deepEqual(
    second.response.findings.map(f => f.id),
    ['F3'],
  );
  assert.equal(second.ledger.nextId, 4);
  assert.deepEqual(
    second.ledger.open.map(f => f.id),
    ['F1', 'F2', 'F3'],
  );
});

void test('response carries the agent output with ids, priorStatus, strengths and declinedToJudge unchanged', () => {
  const priorStatus = [{findingId: 'F9', status: 'resolved' as const}];
  const {response} = applyReview(emptyLedger(), {
    findings: [finding('a')],
    priorStatus,
    strengths: ['Small, focused diff'],
    declinedToJudge: ['Windows paths: the task targets macOS only'],
  });
  assert.deepEqual(response, {
    findings: [{id: 'F1', ...finding('a')}],
    priorStatus,
    strengths: ['Small, focused diff'],
    declinedToJudge: ['Windows paths: the task targets macOS only'],
  });
});

void test('withdrawn and resolved prior findings leave open; unresolved and unmentioned stay', () => {
  const first = applyReview(
    emptyLedger(),
    review([finding('a'), finding('b'), finding('c'), finding('d')]),
  );
  const second = applyReview(
    first.ledger,
    review(
      [],
      [
        {findingId: 'F1', status: 'withdrawn'},
        {findingId: 'F2', status: 'resolved'},
        {findingId: 'F3', status: 'unresolved'},
      ],
    ),
  );
  assert.deepEqual(
    second.ledger.open.map(f => f.id),
    ['F3', 'F4'],
  );
  assert.deepEqual(second.ledger.open[0], first.ledger.open[2]);
});

void test('a withdrawn F1 leaves open', () => {
  const first = applyReview(emptyLedger(), review([finding('a')]));
  const second = applyReview(
    first.ledger,
    review([], [{findingId: 'F1', status: 'withdrawn'}]),
  );
  assert.deepEqual(second.ledger.open, []);
});

void test('minor findings never enter open', () => {
  const {ledger} = applyReview(
    emptyLedger(),
    review([finding('a', 'minor'), finding('b'), finding('c', 'minor')]),
  );
  assert.deepEqual(
    ledger.open.map(f => f.id),
    ['F2'],
  );
  assert.deepEqual(
    ledger.nits.map(f => f.id),
    ['F1', 'F3'],
  );
  const next = applyReview(
    ledger,
    review([finding('d', 'minor')], [{findingId: 'F2', status: 'unresolved'}]),
  );
  assert.deepEqual(
    next.ledger.open.map(f => f.id),
    ['F2'],
  );
  assert.deepEqual(
    next.ledger.nits.map(f => f.id),
    ['F1', 'F3', 'F4'],
  );
});

void test('a conflicting duplicate priorStatus keeps the finding open', () => {
  const first = applyReview(
    emptyLedger(),
    review([finding('a'), finding('b')]),
  );
  const second = applyReview(
    first.ledger,
    review(
      [],
      [
        {findingId: 'F1', status: 'resolved'},
        {findingId: 'F1', status: 'unresolved'},
        {findingId: 'F2', status: 'unresolved'},
        {findingId: 'F2', status: 'withdrawn'},
      ],
    ),
  );
  assert.deepEqual(
    second.ledger.open.map(f => f.id),
    ['F1', 'F2'],
  );
});

void test('a priorStatus for an unknown id is ignored', () => {
  const first = applyReview(emptyLedger(), review([finding('a')]));
  const second = applyReview(
    first.ledger,
    review([], [{findingId: 'F42', status: 'resolved'}]),
  );
  assert.deepEqual(second.ledger, first.ledger);
  assert.deepEqual(second.response.priorStatus, [
    {findingId: 'F42', status: 'resolved'},
  ]);
});

void test('applyReview does not mutate the input ledger', () => {
  const first = applyReview(
    emptyLedger(),
    review([finding('a'), finding('b', 'minor')]),
  );
  const snapshot = structuredClone(first.ledger);
  const second = applyReview(
    first.ledger,
    review(
      [finding('c'), finding('d', 'minor')],
      [{findingId: 'F1', status: 'resolved'}],
    ),
  );
  assert.deepEqual(first.ledger, snapshot);
  assert.notEqual(second.ledger, first.ledger);
  assert.notEqual(second.ledger.open, first.ledger.open);
  assert.notEqual(second.ledger.nits, first.ledger.nits);
});

void test('decide stops blocked when the implementation is blocked', () => {
  assert.deepEqual(
    decide({
      ...baseDecideInput,
      implementationStatus: 'blocked',
      spentUsd: 10,
      maxBudgetUsd: 5,
    }),
    {kind: 'stop', outcome: 'blocked'},
  );
});

void test('decide stops budget_exceeded when spend reaches the budget', () => {
  assert.deepEqual(
    decide({
      ...baseDecideInput,
      openFindings: [finding('a')],
      spentUsd: 5,
      maxBudgetUsd: 5,
    }),
    {kind: 'stop', outcome: 'budget_exceeded'},
  );
});

void test('decide stops budget_exceeded on a failed static check over budget', () => {
  assert.deepEqual(
    decide({
      ...baseDecideInput,
      staticPassed: false,
      spentUsd: 6,
      maxBudgetUsd: 5,
    }),
    {kind: 'stop', outcome: 'budget_exceeded'},
  );
});

void test('decide approves an approvable round even when the budget is spent', () => {
  assert.deepEqual(decide({...baseDecideInput, spentUsd: 6, maxBudgetUsd: 5}), {
    kind: 'approve',
  });
});

void test('decide ignores spend when no budget is set', () => {
  assert.deepEqual(decide({...baseDecideInput, spentUsd: 1e9}), {
    kind: 'approve',
  });
});

void test('critical and important findings enter open in review order', () => {
  const {ledger} = applyReview(
    emptyLedger(),
    review([
      finding('a', 'important'),
      finding('b', 'minor'),
      finding('c', 'critical'),
    ]),
  );
  assert.deepEqual(
    ledger.open.map(f => [f.id, f.severity]),
    [
      ['F1', 'important'],
      ['F3', 'critical'],
    ],
  );
  assert.deepEqual(
    ledger.nits.map(f => [f.id, f.severity]),
    [['F2', 'minor']],
  );
});

void test('bySeverity orders critical, then important, then minor', () => {
  const ordered = bySeverity([
    finding('a', 'minor'),
    finding('b', 'important'),
    finding('c', 'critical'),
    finding('d', 'important'),
  ]);
  assert.deepEqual(
    ordered.map(f => f.claim),
    ['c', 'b', 'd', 'a'],
  );
});

void test('findingBlockers lists critical then important findings and skips minor ones', () => {
  const {ledger} = applyReview(
    emptyLedger(),
    review([
      finding('Missing test', 'important'),
      {...finding('Token leaks', 'critical'), line: undefined},
    ]),
  );
  assert.deepEqual(
    findingBlockers([
      ...ledger.open,
      {...ledger.open[0], id: 'F9', severity: 'minor'},
    ]),
    [
      'F2 (critical) src/a.ts: Token leaks',
      'F1 (important) src/a.ts:3: Missing test',
    ],
  );
});

void test('decide approves when static passed and nothing blocking is open', () => {
  assert.deepEqual(decide({...baseDecideInput, spentUsd: 4, maxBudgetUsd: 5}), {
    kind: 'approve',
  });
});

void test('decide runs another round when static checks fail', () => {
  assert.deepEqual(decide({...baseDecideInput, staticPassed: false}), {
    kind: 'next_round',
  });
});

void test('decide approves when only minor findings are open', () => {
  assert.deepEqual(
    decide({...baseDecideInput, openFindings: [finding('a', 'minor')]}),
    {kind: 'approve'},
  );
});

void test('decide runs another round when a critical or important finding is open', () => {
  for (const severity of ['critical', 'important'] as const) {
    assert.deepEqual(
      decide({
        ...baseDecideInput,
        openFindings: [finding('a', 'minor'), finding('b', severity)],
      }),
      {kind: 'next_round'},
      severity,
    );
  }
  assert.deepEqual(
    decide({
      ...baseDecideInput,
      implementationStatus: 'partial',
      staticPassed: false,
    }),
    {kind: 'next_round'},
  );
});

void test('decide stops blocked with a reason when a failed check made no progress', () => {
  assert.deepEqual(
    decide({...baseDecideInput, staticPassed: false, noProgress: true}),
    {
      kind: 'stop',
      outcome: 'blocked',
      reason:
        'No progress: the last two check attempts failed the same checks with the same changes',
    },
  );
});

void test('decide ignores noProgress when the check passed', () => {
  assert.deepEqual(decide({...baseDecideInput, noProgress: true}), {
    kind: 'approve',
  });
});
