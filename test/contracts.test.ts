import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';

import {
  DEFAULT_MODELS,
  FindingSchema,
  ImplementationResponseSchema,
  PipelineRequestSchema,
  ReviewAgentOutputSchema,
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
  limits: {maxRounds: 2},
};

const validFinding = {
  id: 'F1',
  severity: 'blocking',
  category: 'correctness',
  file: 'src/a.ts',
  claim: 'claim',
  evidence: 'evidence',
};

void test('pipeline request parses without a budget', () => {
  const parsed = PipelineRequestSchema.parse(validRequest);
  assert.equal(parsed.limits.maxRounds, 2);
  assert.equal(parsed.limits.maxBudgetUsd, undefined);
});

void test('pipeline request rejects maxRounds outside 1..3', () => {
  for (const maxRounds of [4, 0]) {
    const result = PipelineRequestSchema.safeParse({
      ...validRequest,
      limits: {maxRounds},
    });
    assert.equal(result.success, false);
  }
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
