// B1 的回归护栏：健康检查不许编数字，也不许把"没查"说成"查了不通"。
//
// 原来的实现无条件写死 toolCount: '66 (gateway)'，而网关自己的生成物
// data/tools-model.json 里 tools 长度是 207。版本号碰巧对、数字是错的，
// 这种"具体的错"比留空更难发现 —— 读的人没有理由怀疑它。
// 同时每次健康检查都真起一次 MCP 会话跑 list_strings，实测 3.1–3.4 s。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readToolModel, reaStatus } from '../../apps/mcp-server/src/health.mjs';

async function withModel(content, fn) {
  const root = await mkdtemp(path.join(tmpdir(), 'jrl-health-'));
  if (content !== null) {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'tools-model.json'), content, 'utf8');
  }
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('readToolModel: 工具数取数组长度，不取自称的 toolCount', async () => {
  // 真实生成物里这两个数一致；不一致时以数组为准 —— 数组是数出来的。
  const doc = JSON.stringify({ toolCount: 999, tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] });
  await withModel(doc, async (root) => {
    const m = readToolModel(root);
    assert.equal(m.toolCount, 3);
    assert.equal(m.source, 'data/tools-model.json');
  });
});

test('readToolModel: 生成物不存在或坏掉时返回 null，不编数字', async () => {
  await withModel(null, async (root) => assert.equal(readToolModel(root), null));
  await withModel('{not json', async (root) => assert.equal(readToolModel(root), null));
  await withModel(JSON.stringify({ tools: 'nope' }), async (root) => assert.equal(readToolModel(root), null));
});

test('readToolModel: 只有 toolCount 字段时退回它', async () => {
  await withModel(JSON.stringify({ toolCount: 207 }), async (root) => {
    assert.equal(readToolModel(root).toolCount, 207);
  });
});

test('reaStatus: 没探活时 available 是 null，不是 true 也不是 false', () => {
  // 核心断言：null 表示"没查"。写 true 等于替一次没做的调用背书，
  // 写 false 会让使用者去排查一个不存在的故障。
  const r = reaStatus({ entry: 'x.mjs', node: 'node', entryExists: true, model: { toolCount: 207, source: 's', generatedAt: null }, probe: null });
  assert.equal(r.available, null);
  assert.equal(r.probed, false);
  assert.equal(r.toolCount, 207);
  assert.match(r.note, /not probed/);
});

test('reaStatus: 探活成功才说 available:true，工具数仍来自生成物', () => {
  const r = reaStatus({
    entry: 'x.mjs', node: 'node', entryExists: true,
    model: { toolCount: 207, source: 'data/tools-model.json', generatedAt: null },
    probe: { ok: true, result: { serverInfo: { name: 'rea-lite', version: '6.5.0' } } },
  });
  assert.equal(r.available, true);
  assert.equal(r.probed, true);
  assert.equal(r.toolCount, 207);
  assert.deepEqual(r.serverInfo, { name: 'rea-lite', version: '6.5.0' });
});

test('reaStatus: 探活失败才说 available:false 并带上错误', () => {
  const r = reaStatus({ entry: 'x.mjs', node: 'node', entryExists: true, model: null, probe: { ok: false, error: 'boom' } });
  assert.equal(r.available, false);
  assert.equal(r.error, 'boom');
  assert.equal(r.toolCount, null);
});

test('reaStatus: 未配置入口时不探活也不用探，且说清怎么配', () => {
  const r = reaStatus({ entry: null, node: 'node', entryExists: false, model: null, probe: null });
  assert.equal(r.configured, false);
  assert.equal(r.available, false);
  assert.equal(r.resolvable, false);
  assert.match(r.note, /REA_LITE_PROXY/);
});

test('reaStatus: 入口配了但文件不在，报 resolvable:false 而不是 available:false 之外的猜测', () => {
  const r = reaStatus({ entry: 'missing.mjs', node: 'node', entryExists: false, model: null, probe: null });
  assert.equal(r.configured, true);
  assert.equal(r.resolvable, false);
  assert.equal(r.available, false);
  assert.match(r.note, /does not exist/);
});
