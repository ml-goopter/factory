import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ReviewAgentOutput} from '../src/contracts.js';
import {applyReview, decide, emptyLedger} from '../src/decide.js';

type NewFinding = ReviewAgentOutput['findings'][number];

function finding(
  claim: string,
  severity: NewFinding['severity'] = 'blocking',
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

const baseDecideInput = {
  implementationStatus: 'complete' as const,
  staticPassed: true,
  openBlocking: 0,
  spentUsd: 0,
};

void test('emptyLedger starts with no findings and id 1', () => {
  assert.deepEqual(emptyLedger(), {open: [], nits: [], nextId: 1});
});

void test('ids continue across reviews', () => {
  const first = applyReview(emptyLedger(), {
    findings: [finding('a'), finding('b')],
    priorStatus: [],
  });
  assert.deepEqual(
    first.response.findings.map(f => f.id),
    ['F1', 'F2'],
  );
  assert.equal(first.ledger.nextId, 3);
  const second = applyReview(first.ledger, {
    findings: [finding('c')],
    priorStatus: [],
  });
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

void test('response carries the agent output with ids and priorStatus unchanged', () => {
  const priorStatus = [{findingId: 'F9', status: 'resolved' as const}];
  const {response} = applyReview(emptyLedger(), {
    findings: [finding('a')],
    priorStatus,
  });
  assert.deepEqual(response, {
    findings: [{id: 'F1', ...finding('a')}],
    priorStatus,
  });
});

void test('withdrawn and resolved prior findings leave open; unresolved and unmentioned stay', () => {
  const first = applyReview(emptyLedger(), {
    findings: [finding('a'), finding('b'), finding('c'), finding('d')],
    priorStatus: [],
  });
  const second = applyReview(first.ledger, {
    findings: [],
    priorStatus: [
      {findingId: 'F1', status: 'withdrawn'},
      {findingId: 'F2', status: 'resolved'},
      {findingId: 'F3', status: 'unresolved'},
    ],
  });
  assert.deepEqual(
    second.ledger.open.map(f => f.id),
    ['F3', 'F4'],
  );
  assert.deepEqual(second.ledger.open[0], first.ledger.open[2]);
});

void test('a withdrawn F1 leaves open', () => {
  const first = applyReview(emptyLedger(), {
    findings: [finding('a')],
    priorStatus: [],
  });
  const second = applyReview(first.ledger, {
    findings: [],
    priorStatus: [{findingId: 'F1', status: 'withdrawn'}],
  });
  assert.deepEqual(second.ledger.open, []);
});

void test('nits never enter open', () => {
  const {ledger} = applyReview(emptyLedger(), {
    findings: [finding('a', 'nit'), finding('b'), finding('c', 'nit')],
    priorStatus: [],
  });
  assert.deepEqual(
    ledger.open.map(f => f.id),
    ['F2'],
  );
  assert.deepEqual(
    ledger.nits.map(f => f.id),
    ['F1', 'F3'],
  );
  const next = applyReview(ledger, {
    findings: [finding('d', 'nit')],
    priorStatus: [{findingId: 'F2', status: 'unresolved'}],
  });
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
  const first = applyReview(emptyLedger(), {
    findings: [finding('a'), finding('b')],
    priorStatus: [],
  });
  const second = applyReview(first.ledger, {
    findings: [],
    priorStatus: [
      {findingId: 'F1', status: 'resolved'},
      {findingId: 'F1', status: 'unresolved'},
      {findingId: 'F2', status: 'unresolved'},
      {findingId: 'F2', status: 'withdrawn'},
    ],
  });
  assert.deepEqual(
    second.ledger.open.map(f => f.id),
    ['F1', 'F2'],
  );
});

void test('a priorStatus for an unknown id is ignored', () => {
  const first = applyReview(emptyLedger(), {
    findings: [finding('a')],
    priorStatus: [],
  });
  const second = applyReview(first.ledger, {
    findings: [],
    priorStatus: [{findingId: 'F42', status: 'resolved'}],
  });
  assert.deepEqual(second.ledger, first.ledger);
  assert.deepEqual(second.response.priorStatus, [
    {findingId: 'F42', status: 'resolved'},
  ]);
});

void test('applyReview does not mutate the input ledger', () => {
  const first = applyReview(emptyLedger(), {
    findings: [finding('a'), finding('b', 'nit')],
    priorStatus: [],
  });
  const snapshot = structuredClone(first.ledger);
  const second = applyReview(first.ledger, {
    findings: [finding('c'), finding('d', 'nit')],
    priorStatus: [{findingId: 'F1', status: 'resolved'}],
  });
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
      openBlocking: 1,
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

void test('decide runs another round when blocking findings are open', () => {
  assert.deepEqual(decide({...baseDecideInput, openBlocking: 2}), {
    kind: 'next_round',
  });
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
