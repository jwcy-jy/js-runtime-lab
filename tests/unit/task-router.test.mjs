import { test } from 'node:test';
import assert from 'node:assert';
import { routeByExt, decide } from '../../apps/task-router/src/index.mjs';

test('js 路由到 runtime', () => {
  assert.equal(routeByExt('a.mjs').engine, 'runtime');
});
test('exe 路由到 rea', () => {
  assert.equal(routeByExt('a.exe').engine, 'rea');
});
test('未知扩展回退 runtime', () => {
  const r = decide('a.unknown.js');
  assert.equal(r.engine, 'runtime');
  assert.equal(r.matched, true);
});
