import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {TestSpec} from '../src/contracts.js';
import {
  DEFAULT_TEST_TIMEOUT_MS,
  MAX_SUITES,
  fillTestCommand,
  testRunSlot,
  validateSuites,
} from '../src/test-spec.js';

const hootSpec: TestSpec = {
  command: "run --tags '{suites}'",
  suitePattern: '^@[a-z_]+/unit/[a-z_]+$',
  item: 'web:WebSuite.test_unit_desktop[{suite}]',
};

const plainSpec: TestSpec = {command: 'run {suites}', suitePattern: '.*'};

void test('fills each suite into the item template and joins them', () => {
  assert.equal(
    fillTestCommand(hootSpec, ['@a/unit/x', '@b/unit/y']),
    "run --tags 'web:WebSuite.test_unit_desktop[@a/unit/x],web:WebSuite.test_unit_desktop[@b/unit/y]'",
  );
});

void test('defaults to the bare suite joined by a comma', () => {
  assert.equal(fillTestCommand(plainSpec, ['a', 'b']), 'run a,b');
});

void test('uses a custom join', () => {
  assert.equal(
    fillTestCommand({...plainSpec, join: ' '}, ['a', 'b']),
    'run a b',
  );
});

void test('accepts suites that fully match the pattern', () => {
  assert.deepEqual(validateSuites(hootSpec, ['@a/unit/x', '@b/unit/y']), {
    ok: true,
  });
});

void test('refuses a suite that does not match the pattern', () => {
  const result = validateSuites(hootSpec, ['@a/unit/x', '@b/tour/y']);
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.error, /@b\/tour\/y/);
});

void test('refuses a suite that only partly matches an unanchored pattern', () => {
  const spec: TestSpec = {command: '{suites}', suitePattern: '[a-z]+'};
  const result = validateSuites(spec, ['abc1']);
  assert.equal(result.ok, false);
  assert.match(result.ok ? '' : result.error, /abc1/);
});

void test('refuses suites with unsafe characters', () => {
  const open: TestSpec = {command: '{suites}', suitePattern: '.*'};
  for (const suite of [
    "@a/unit/x'",
    '@a/unit/x;rm',
    '$(id)',
    'a b',
    'a\nb',
    'a'.repeat(201),
    'a`id`',
    'a|b',
    'a&b',
    'a>b',
    'a<b',
    'a*',
    'a?',
    'a{b',
    'a}b',
    'a{suite}b',
    '-x',
    '--help',
  ]) {
    const result = validateSuites(open, [suite]);
    assert.equal(result.ok, false, JSON.stringify(suite));
    assert.ok(
      !result.ok && result.error.includes(JSON.stringify(suite)),
      JSON.stringify(suite),
    );
  }
});

void test('accepts a suite of 200 characters', () => {
  const open: TestSpec = {command: '{suites}', suitePattern: '.*'};
  assert.deepEqual(validateSuites(open, ['a'.repeat(200)]), {ok: true});
});

void test('refuses more than the maximum number of suites', () => {
  const suites = Array.from({length: MAX_SUITES + 1}, (_, i) => `s${i}`);
  assert.equal(MAX_SUITES, 20);
  assert.equal(validateSuites(plainSpec, suites).ok, false);
  assert.equal(validateSuites(plainSpec, suites.slice(0, 20)).ok, true);
});

void test('refuses an empty suite list', () => {
  assert.equal(validateSuites(plainSpec, []).ok, false);
});

void test('derives a database-safe slot name from the run id', () => {
  assert.equal(
    testRunSlot('20261204T182457-b95c82'),
    'factory_20261204t182457_b95c82',
  );
});

void test('default test timeout is fifteen minutes', () => {
  assert.equal(DEFAULT_TEST_TIMEOUT_MS, 900000);
});

void test('fills suites literally without replacement patterns', () => {
  assert.equal(
    fillTestCommand({...plainSpec, item: '[{suite}]'}, ["$&$'"]),
    "run [$&$']",
  );
});

void test('refuses a suite that starts with a dash', () => {
  const result = validateSuites(plainSpec, ['-rf']);
  assert.deepEqual(result, {
    ok: false,
    error: 'test suite "-rf" must not start with -',
  });
  assert.deepEqual(validateSuites(plainSpec, ['a-b']), {ok: true});
});
