import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../../apps/trace-analyzer/src/index.mjs';

async function makeTrace(events, summary) {
  const dir = await mkdtemp(path.join(tmpdir(), 'jrl-analyze-'));
  await writeFile(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary), 'utf8');
  return dir;
}

test('analyze: summary 缺 missing_apis 时不抛，按空处理', async () => {
  const dir = await makeTrace([], { env_version: 'v2', truncated: false });
  try {
    const r = await analyze(dir);
    assert.equal(r.analysis.observations.length > 0, true);
    assert.ok(r.analysis.observations.some((s) => s.includes('missing_apis')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('analyze: 属性名带点时只切第一个点', async () => {
  const dir = await makeTrace(
    [{ event_id: 0, target: 'location', property: 'host.name', type: 'property_read', status: 'missing', details: {} }],
    { env_version: 'v2', missing_apis: ['location.host.name'], truncated: false },
  );
  try {
    const r = await analyze(dir);
    const rec = r.analysis.recommendations[0];
    assert.equal(rec.target, 'location');
    assert.equal(rec.property, 'host.name');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('analyze: events.jsonl 不存在时按空事件处理', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'jrl-analyze-'));
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify({ env_version: 'v2', missing_apis: [] }), 'utf8');
  try {
    const r = await analyze(dir);
    assert.deepEqual(r.analysis.recommendations, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
