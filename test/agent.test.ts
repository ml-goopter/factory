import assert from 'node:assert/strict';
import {test} from 'node:test';

import {DEFAULT_MODEL} from '../src/agent.js';

void test('default model is set', () => {
  assert.equal(DEFAULT_MODEL, 'claude-opus-5-5');
});
