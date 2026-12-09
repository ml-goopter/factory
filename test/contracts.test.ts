import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';

import {
  DEFAULT_MODELS,
  FindingSchema,
  ImplementationResponseSchema,
  PipelineRequestSchema,
  PipelineResponseSchema,
  RepoProfileSchema,
  ReviewAgentOutputSchema,
  RoundSchema,
  RunStateSchema,
  TaskSchema,
  TestSpecSchema,
} from '../src/contracts.js';

const validRequest = {
  task: {
    id: 't1',
    title: 'Title',
    goal: 'Goal',
    acceptanceCriteria: ['works'],
    scope: {include: ['src/**']},
  },
  repo: {path: '/tmp/repo', baseRef: 'main'},
  limits: {},
};

const validFinding = {
  id: 'F1',
  severity: 'important',
  category: 'correctness',
  file: 'src/a.ts',
  claim: 'claim',
  evidence: 'evidence',
};

const validState = {
  runId: '20261207T100000-aaaaaa',
  request: validRequest,
  worktreePath: '/tmp/work/r1',
  baseCommit: '0123456789abcdef0123456789abcdef01234567',
  round: 1,
  step: 'done',
  rounds: [],
  spentUsd: 0,
  ledger: {open: [], nits: [], nextId: 1},
};

void test('a state.json without answers still parses', () => {
  assert.ok(RunStateSchema.safeParse(validState).success);
  const answer = {round: 2, text: 'use X', at: '2026-12-07T00:00:00.000Z'};
  assert.ok(
    RunStateSchema.safeParse({...validState, answers: [answer]}).success,
  );
  assert.ok(
    !RunStateSchema.safeParse({
      ...validState,
      answers: [{...answer, extra: true}],
    }).success,
  );
});

void test('an answer records who gave it, optionally', () => {
  const answer = {round: 2, text: 'use X', at: '2026-12-07T00:00:00.000Z'};
  for (const by of ['user', 'session']) {
    assert.ok(
      RunStateSchema.safeParse({...validState, answers: [{...answer, by}]})
        .success,
      by,
    );
  }
  assert.ok(
    !RunStateSchema.safeParse({
      ...validState,
      answers: [{...answer, by: 'robot'}],
    }).success,
  );
  const old = RunStateSchema.parse({...validState, answers: [answer]});
  assert.equal('by' in old.answers![0], false);
  assert.ok(
    PipelineResponseSchema.safeParse({
      runId: 'r',
      outcome: 'approved',
      branch: 'factory/t1',
      worktreePath: '/w',
      openFindings: [],
      nits: [],
      rounds: [],
      totalCostUsd: 0,
      answers: [answer, {...answer, by: 'user'}],
    }).success,
  );
});

void test('pipeline request parses without a budget', () => {
  const parsed = PipelineRequestSchema.parse(validRequest);
  assert.deepEqual(parsed.limits, {});
});

void test('pipeline request accepts maxRounds and drops it', () => {
  const parsed = PipelineRequestSchema.parse({
    ...validRequest,
    limits: {maxRounds: 3, maxBudgetUsd: 5},
  });
  assert.deepEqual(parsed.limits, {maxBudgetUsd: 5});
});

void test('pipeline request rejects unknown limits', () => {
  const result = PipelineRequestSchema.safeParse({
    ...validRequest,
    limits: {maxMinutes: 3},
  });
  assert.equal(result.success, false);
});

void test('pipeline response still accepts the max_rounds outcome', () => {
  const result = PipelineResponseSchema.safeParse({
    runId: 'r1',
    outcome: 'max_rounds',
    branch: 'factory/t1',
    worktreePath: '/tmp/work/r1',
    openFindings: [],
    nits: [],
    rounds: [],
    totalCostUsd: 0,
  });
  assert.equal(result.success, true);
});

void test('pipeline request rejects unknown keys', () => {
  const result = PipelineRequestSchema.safeParse({...validRequest, extra: 1});
  assert.equal(result.success, false);
});

void test('finding accepts a valid finding', () => {
  assert.equal(FindingSchema.safeParse(validFinding).success, true);
});

void test('finding rejects an unknown severity', () => {
  const result = FindingSchema.safeParse({...validFinding, severity: 'major'});
  assert.equal(result.success, false);
});

void test('finding accepts critical, important and minor', () => {
  for (const severity of ['critical', 'important', 'minor']) {
    assert.equal(
      FindingSchema.parse({...validFinding, severity}).severity,
      severity,
    );
  }
});

void test('a stored finding reads blocking as important and nit as minor', () => {
  assert.equal(
    FindingSchema.parse({...validFinding, severity: 'blocking'}).severity,
    'important',
  );
  assert.equal(
    FindingSchema.parse({...validFinding, severity: 'nit'}).severity,
    'minor',
  );
});

void test('a legacy state.json and response.json map old severities everywhere', () => {
  const blocking = {...validFinding, severity: 'blocking'};
  const nit = {...validFinding, id: 'F2', severity: 'nit'};
  const state = RunStateSchema.parse({
    ...validState,
    ledger: {open: [blocking], nits: [nit], nextId: 3},
  });
  assert.equal(state.ledger.open[0].severity, 'important');
  assert.equal(state.ledger.nits[0].severity, 'minor');
  const response = PipelineResponseSchema.parse({
    runId: 'r',
    outcome: 'max_rounds',
    branch: 'factory/t1',
    worktreePath: '/w',
    openFindings: [blocking],
    nits: [nit],
    rounds: [],
    totalCostUsd: 0,
  });
  assert.equal(response.openFindings[0].severity, 'important');
  assert.equal(response.nits[0].severity, 'minor');
});

void test('review agent output takes only the new severities and requires strengths and declinedToJudge', () => {
  const {id, ...fields} = validFinding;
  assert.equal(id, 'F1');
  const output = {
    findings: [{...fields, severity: 'critical'}],
    priorStatus: [],
    strengths: ['clear'],
    declinedToJudge: ['perf: out of scope'],
  };
  assert.ok(ReviewAgentOutputSchema.safeParse(output).success);
  for (const severity of ['blocking', 'nit']) {
    assert.ok(
      !ReviewAgentOutputSchema.safeParse({
        ...output,
        findings: [{...fields, severity}],
      }).success,
      severity,
    );
  }
  for (const key of ['strengths', 'declinedToJudge'] as const) {
    const rest: Record<string, unknown> = {...output};
    delete rest[key];
    assert.ok(!ReviewAgentOutputSchema.safeParse(rest).success, key);
  }
  const schema = z.toJSONSchema(ReviewAgentOutputSchema, {
    target: 'draft-7',
  }) as unknown as {
    required: string[];
    properties: {
      findings: {items: {properties: {severity: {enum: string[]}}}};
      strengths: {type: string; items: {type: string}};
      declinedToJudge: {type: string; items: {type: string}};
    };
  };
  assert.deepEqual([...schema.required].sort(), [
    'declinedToJudge',
    'findings',
    'priorStatus',
    'strengths',
  ]);
  assert.deepEqual(schema.properties.findings.items.properties.severity.enum, [
    'critical',
    'important',
    'minor',
  ]);
  assert.deepEqual(schema.properties.strengths, {
    type: 'array',
    items: {type: 'string'},
  });
  assert.deepEqual(schema.properties.declinedToJudge, {
    type: 'array',
    items: {type: 'string'},
  });
});

void test('implementation response JSON schema requires all fields', () => {
  const schema = z.toJSONSchema(ImplementationResponseSchema) as {
    type: string;
    required: string[];
  };
  assert.equal(schema.type, 'object');
  for (const key of [
    'status',
    'summary',
    'responses',
    'testsRun',
    'blockers',
  ]) {
    assert.ok(schema.required.includes(key), key);
  }
});

void test('review agent output findings carry no id', () => {
  const schema = z.toJSONSchema(ReviewAgentOutputSchema) as unknown as {
    properties: {
      findings: {
        items: {properties: Record<string, unknown>; required: string[]};
      };
    };
  };
  const items = schema.properties.findings.items;
  assert.equal('id' in items.properties, false);
  assert.ok('claim' in items.properties);
  assert.equal(items.required.includes('id'), false);
});

void test('default models', () => {
  assert.deepEqual(DEFAULT_MODELS, {
    implementation: {model: 'claude-opus-5-5', effort: 'high'},
    review: {model: 'claude-opus-5-5', effort: 'xhigh'},
  });
});

const validSpec = {command: "run '{suites}'", suitePattern: '^[a-z]+$'};

void test('test spec accepts a command with one suites placeholder', () => {
  assert.equal(TestSpecSchema.safeParse(validSpec).success, true);
});

void test('test spec refuses a command without the suites placeholder', () => {
  const result = TestSpecSchema.safeParse({...validSpec, command: 'run'});
  assert.equal(result.success, false);
});

void test('test spec refuses a command with the suites placeholder twice', () => {
  const result = TestSpecSchema.safeParse({
    ...validSpec,
    command: 'run {suites} {suites}',
  });
  assert.equal(result.success, false);
});

void test('test spec refuses a suite pattern that does not compile', () => {
  const result = TestSpecSchema.safeParse({...validSpec, suitePattern: '(['});
  assert.equal(result.success, false);
});

void test('test spec refuses unknown keys', () => {
  const result = TestSpecSchema.safeParse({...validSpec, extra: 1});
  assert.equal(result.success, false);
});

void test('task accepts test suites', () => {
  const result = TaskSchema.safeParse({
    ...validRequest.task,
    tests: {suites: ['a']},
  });
  assert.equal(result.success, true);
});

void test('task tests refuse unknown keys', () => {
  const result = TaskSchema.safeParse({
    ...validRequest.task,
    tests: {suites: [], command: 'x'},
  });
  assert.equal(result.success, false);
});

void test('repo profile accepts a test spec', () => {
  const result = RepoProfileSchema.safeParse({
    checks: [],
    tests: {...validSpec, item: 'x[{suite}]', join: ' ', timeoutMs: 1000},
  });
  assert.equal(result.success, true);
});

void test('test spec timeoutMs must be a positive integer within the timer range', () => {
  for (const timeoutMs of [0, -1, 1.5, 2147423648]) {
    const result = TestSpecSchema.safeParse({...validSpec, timeoutMs});
    assert.equal(result.success, false, String(timeoutMs));
  }
  for (const timeoutMs of [1, 2147423647]) {
    const result = TestSpecSchema.safeParse({...validSpec, timeoutMs});
    assert.equal(result.success, true, String(timeoutMs));
  }
});

const validImplementationResponse = {
  status: 'complete',
  summary: 's',
  responses: [],
  testsRun: [],
  blockers: [],
};

void test('implementation response parses without test suites', () => {
  const result = ImplementationResponseSchema.safeParse(
    validImplementationResponse,
  );
  assert.equal(result.success, true);
});

void test('implementation response accepts test suites', () => {
  const result = ImplementationResponseSchema.safeParse({
    ...validImplementationResponse,
    testSuites: [{suite: '@a/unit/x', file: 'static/tests/x.test.js'}],
  });
  assert.equal(result.success, true);
});

void test('implementation response accepts at most 20 test suites', () => {
  const testSuites = (n: number) =>
    Array.from({length: n}, (_, i) => ({suite: `s${i}`, file: `f${i}`}));
  for (const [n, ok] of [
    [20, true],
    [21, false],
  ] as const) {
    const result = ImplementationResponseSchema.safeParse({
      ...validImplementationResponse,
      testSuites: testSuites(n),
    });
    assert.equal(result.success, ok, String(n));
  }
});

void test('implementation response draft-07 JSON schema builds', () => {
  const schema = z.toJSONSchema(ImplementationResponseSchema, {
    target: 'draft-7',
  }) as {properties: Record<string, unknown>; required: string[]};
  assert.ok('testSuites' in schema.properties);
  assert.equal(schema.required.includes('testSuites'), false);
});

void test('pipeline request accepts caller implementation files', () => {
  const result = PipelineRequestSchema.safeParse({
    ...validRequest,
    implementation: {systemPromptFile: '/a', skillsDir: '/b'},
  });
  assert.equal(result.success, true);
  assert.equal(PipelineRequestSchema.safeParse(validRequest).success, true);
});

void test('pipeline request implementation refuses unknown keys', () => {
  const result = PipelineRequestSchema.safeParse({
    ...validRequest,
    implementation: {other: 1},
  });
  assert.equal(result.success, false);
});

const validChangeSet = {files: [], diff: '', outOfScope: []};

function roundWith(extra: Record<string, unknown>) {
  return {
    round: 1,
    implementation: {
      request: {
        task: validRequest.task,
        round: 1,
        findingsToAddress: [],
        failedChecks: [],
      },
      response: validImplementationResponse,
      sessionId: 's1',
      costUsd: 0,
      ...extra,
    },
    staticCheck: {
      request: {
        worktreePath: '/tmp/w',
        baseRef: 'main',
        round: 1,
        checks: [],
        scope: {include: ['src/**']},
      },
      response: {passed: true, changes: validChangeSet, outcomes: []},
    },
  };
}

void test('round implementation call accepts an optional subagents count', () => {
  assert.equal(RoundSchema.safeParse(roundWith({subagents: 2})).success, true);
  assert.equal(RoundSchema.safeParse(roundWith({})).success, true);
  assert.equal(
    RoundSchema.safeParse(roundWith({subagents: -1})).success,
    false,
  );
});

function legacyReviewedRound(response: Record<string, unknown>) {
  const blocking = {...validFinding, severity: 'blocking'};
  const nit = {...validFinding, id: 'F2', severity: 'nit'};
  const round = roundWith({});
  return {
    ...round,
    implementation: {
      ...round.implementation,
      request: {...round.implementation.request, findingsToAddress: [blocking]},
    },
    review: {
      request: {
        task: validRequest.task,
        round: 1,
        changes: validChangeSet,
        staticChecks: [],
        testsRun: [],
        priorFindings: [blocking],
        disputes: [],
      },
      response: {findings: [blocking, nit], priorStatus: [], ...response},
      sessionId: 's2',
      costUsd: 0,
    },
  };
}

void test('a stored round maps legacy severities and loads without strengths', () => {
  const round = RoundSchema.parse(legacyReviewedRound({}));
  assert.deepEqual(
    round.implementation.request.findingsToAddress.map(f => f.severity),
    ['important'],
  );
  assert.deepEqual(
    round.review?.request.priorFindings.map(f => f.severity),
    ['important'],
  );
  assert.deepEqual(
    round.review?.response.findings.map(f => f.severity),
    ['important', 'minor'],
  );
  assert.equal(round.review?.response.strengths, undefined);
  assert.equal(round.review?.response.declinedToJudge, undefined);
});

void test('a round review response keeps strengths and declinedToJudge', () => {
  const round = RoundSchema.parse(
    legacyReviewedRound({
      strengths: ['clear'],
      declinedToJudge: ['perf: out of scope'],
    }),
  );
  assert.deepEqual(round.review?.response.strengths, ['clear']);
  assert.deepEqual(round.review?.response.declinedToJudge, [
    'perf: out of scope',
  ]);
});
