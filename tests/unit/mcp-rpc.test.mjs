// C3 的回归护栏：JSON-RPC 主循环的分支。
//
// 这里能测的前提是 handle() 被从 stdio 里剥出来（apps/mcp-server/src/rpc.mjs）——
// 在那之前，import 那个文件等于启动网关，所以它一条测试都没有。
//
// 最要紧的两条：
//   * 未知能力组必须在写盘之前返回（否则测试会改到真实的 config/mcp-state.json）；
//   * 工具抛错要变成 isError 的结果，而不是协议错误 —— 调用方需要看到原文。

import { test } from 'node:test';
import assert from 'node:assert';
import { createHandler, TOOLS, GROUPS } from '../../apps/mcp-server/src/rpc.mjs';

function harness(over = {}) {
  const calls = { saved: [], invoked: [], health: 0 };
  const initial = { enabled: ['runtime', 'env', 'proxy', 'trace', 'analysis', 'report'], rea: false, pcap: false };
  const state = JSON.parse(JSON.stringify(over.state || initial));
  const deps = {
    loadState: () => JSON.parse(JSON.stringify(state)),
    saveState: (s) => { calls.saved.push(s); return s; },
    healthCheck: async () => { calls.health++; return { ok: true, engine: 'js-runtime-lab' }; },
    invokeTool: async (name, args) => { calls.invoked.push([name, args]); return { ok: true, tool: name }; },
    ...over.deps,
  };
  return { handle: createHandler(deps), calls };
}

function payload(resp) {
  assert.equal(resp.result.isError, false);
  const first = resp.result.content[0];
  assert.equal(first.type, 'text');
  return JSON.parse(first.text);
}

test('initialize: 回协议版本与 serverInfo，并声明 tools 能力', async () => {
  const { handle } = harness();
  const r = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(r.jsonrpc, '2.0');
  assert.equal(r.id, 1);
  assert.equal(r.result.protocolVersion, '2025-11-25');
  assert.deepEqual(r.result.capabilities, { tools: {} });
  assert.deepEqual(r.result.serverInfo, { name: 'js-runtime-lab', version: '0.1.0' });
});

test('notifications/initialized: 是通知，不回包', async () => {
  const { handle } = harness();
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('tools/list: 四个元工具，每个都带 object 形状的 inputSchema', async () => {
  const { handle } = harness();
  const r = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(r.result.tools.map((t) => t.name), ['health_check', 'list_capabilities', 'activate_tool_group', 'invoke_tool']);
  for (const t of r.result.tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(typeof t.description, 'string');
  }
  const act = r.result.tools.find((t) => t.name === 'activate_tool_group');
  assert.deepEqual(act.inputSchema.required, ['group', 'enabled']);
  assert.equal(r.result.tools.length, TOOLS.length);
});

test('未知 method：带 id 回 -32601，不带 id 就完全不回（通知不许被当成请求）', async () => {
  const { handle } = harness();
  const withId = await handle({ jsonrpc: '2.0', id: 7, method: 'resources/list' });
  assert.equal(withId.error.code, -32601);
  assert.match(withId.error.message, /method not found: resources\/list/);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'resources/list' }), null);
});

test('非对象输入直接吞掉，不抛也不回（stdio 上一条坏行不该杀掉进程）', async () => {
  const { handle } = harness();
  assert.equal(await handle(null), null);
  assert.equal(await handle('not json'), null);
  assert.equal(await handle(42), null);
});

test('tools/call 未知工具名：-32601，且不会穿透到 invokeTool', async () => {
  const { handle, calls } = harness();
  const r = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  assert.equal(r.error.code, -32601);
  assert.match(r.error.message, /unknown tool: no_such_tool/);
  assert.deepEqual(calls.invoked, []);
});

test('activate_tool_group 未知组：-32602，且必须在 saveState 之前返回', async () => {
  const { handle, calls } = harness();
  const r = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'activate_tool_group', arguments: { group: 'pcap2', enabled: true } } });
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /unknown group: pcap2/);
  assert.deepEqual(calls.saved, [], '未知组不许触发 saveState');
});

test('activate_tool_group 已知组：rea/pcap 存布尔，其余存进 enabled 数组', async () => {
  const { handle, calls } = harness();
  const out = payload(await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'activate_tool_group', arguments: { group: 'rea', enabled: true } } }));
  assert.equal(out.rea, true);
  assert.equal(typeof out.rea, 'boolean', 'rea 是开关，不是数组成员');
  assert.equal(calls.saved.length, 1);

  await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'activate_tool_group', arguments: { group: 'report', enabled: false } } });
  const second = calls.saved[1];
  assert.ok(!second.enabled.includes('report'), '关掉的组要从 enabled 里删掉');
  assert.deepEqual(calls.saved[0].enabled, ['runtime', 'env', 'proxy', 'trace', 'analysis', 'report'], '第一次调用不许改到别的组');
});

test('list_capabilities：八个组全列，rea/pcap 读布尔、其余读 enabled 数组', async () => {
  const { handle } = harness({ state: { enabled: ['runtime', 'trace'], rea: true, pcap: false } });
  const rows = payload(await handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_capabilities', arguments: {} } }));
  assert.deepEqual(rows.map((r) => r.group), Object.keys(GROUPS));
  const by = new Map(rows.map((r) => [r.group, r.enabled]));
  assert.equal(by.get('runtime'), true);
  assert.equal(by.get('env'), false);
  assert.equal(by.get('rea'), true);
  assert.equal(by.get('pcap'), false);
  for (const r of rows) assert.equal(typeof r.desc, 'string');
});

test('health_check / invoke_tool：都走注入的实现，handler 自己不碰磁盘', async () => {
  const { handle, calls } = harness();
  const h = payload(await handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'health_check', arguments: { probe: false } } }));
  assert.equal(h.engine, 'js-runtime-lab');
  assert.equal(calls.health, 1);
  const inv = payload(await handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'invoke_tool', arguments: { tool: 'run_sample', arguments: { sample: 's.mjs' } } } }));
  assert.equal(inv.tool, 'run_sample');
  assert.deepEqual(calls.invoked, [['run_sample', { sample: 's.mjs' }]]);
});

test('工具抛错：变成 isError 的结果并带原文，不是协议错误', async () => {
  const { handle } = harness({ deps: { invokeTool: async () => { throw new Error('sample not found: x.mjs'); } } });
  const r = await handle({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'invoke_tool', arguments: { tool: 'run_sample' } } });
  assert.equal(r.error, undefined, '工具失败不是协议失败');
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /^error: sample not found: x\.mjs$/);
});

test('三个内容型工具的返回值都是可解析的 JSON 文本', async () => {
  const { handle } = harness();
  for (const name of ['health_check', 'list_capabilities', 'invoke_tool']) {
    const args = name === 'invoke_tool' ? { tool: 'echo' } : {};
    const r = await handle({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(typeof JSON.parse(r.result.content[0].text), 'object');
  }
});
