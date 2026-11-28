import { test } from 'node:test';
import assert from 'node:assert';
import { getEnvironment } from '../../packages/env-core/src/index.mjs';

test('v2 含 screen', () => {
  assert.ok(getEnvironment('v2').objects.includes('screen'));
});
test('v1 不含 performance', () => {
  assert.ok(!getEnvironment('v1').objects.includes('performance'));
});
