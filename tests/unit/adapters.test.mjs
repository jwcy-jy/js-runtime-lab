// C3：三个 adapter 的契约。
//
// 这三个包各自十几行、没有一行 IO，所以它们真正的风险不是算错，而是漂移：
// dsh-mcp 声明的能力名要和 mcp-server 的 TOOLS 同名，rea-gateway 的默认值要和
// config-loader 的解析结果一致，rea-v8-inspector 的字段映射要和 CDP 的 JSON 对得上。
// 漂了不会有任何运行时报错，只会让适配器描述一个不存在的网关。

import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

import { CAPABILITIES, healthCheck, listCapabilities } from '../../packages/adapters/dsh-mcp/src/index.mjs';
import { GATEWAY, gatewayStatus } from '../../packages/adapters/rea-gateway/src/index.mjs';
import { discoverInspectTargets, inspectVersion } from '../../packages/adapters/rea-v8-inspector/src/index.mjs';
import { TOOLS } from '../../apps/mcp-server/src/rpc.mjs';

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, '..', '..');

// ---- dsh-mcp ----

test('dsh-mcp: 声明的能力名必须与 mcp-server 的 TOOLS 完全同名同序', async () => {
  // 本文件最要紧的一条：适配器是给外部消费者看的说明，网关才是实现。
  // 两边不同名时，消费方按 adapter 写的名字去调，网关回 -32601，而没有一处会报错。
  assert.deepEqual(CAPABILITIES.map((c) => c.name), TOOLS.map((t) => t.name));
  for (const c of CAPABILITIES) assert.equal(typeof c.desc, 'string');
});

test('dsh-mcp: healthCheck 原样带回 state，listCapabilities 返回同一份声明', async () => {
  assert.deepEqual(healthCheck(), { ok: true, engine: 'js-runtime-lab', state: {} });
  const state = { enabled: ['runtime'], rea: false };
  assert.deepEqual(healthCheck(state).state, state);
  assert.equal(listCapabilities(), CAPABILITIES, '返回的应该是那份常量，不是拷贝');
});

// ---- rea-gateway ----

test('rea-gateway: 形状固定，configured 只能由 entry 是否解析出来决定', async () => {
  assert.equal(GATEWAY.mode, 'gateway');
  assert.deepEqual(GATEWAY.activeBundles, ['nav', 'native']);
  assert.equal(GATEWAY.status, 'unknown');
  assert.equal(typeof GATEWAY.entry, 'string');
  assert.equal(typeof GATEWAY.child, 'string');
  assert.equal(GATEWAY.configured, GATEWAY.entry !== '', 'configured 必须与 entry 一致，否则适配器在描述一个不存在的网关');
  assert.ok(
    ['config:rea.gatewayEntry', 'env:REA_LITE_PROXY', 'project:tools/dsh-rea-mcp-lite', 'cwd:tools/dsh-rea-mcp-lite', 'none'].includes(GATEWAY.entrySource),
    'entrySource 只可能是 config-loader 认识的那几个：' + GATEWAY.entrySource,
  );
});

test('rea-gateway: configured 为真时 entry 是绝对路径；为假时 entry 是空串且 entrySource 是 none', async () => {
  if (GATEWAY.configured) {
    assert.notEqual(GATEWAY.entrySource, 'none');
    assert.ok(path.isAbsolute(GATEWAY.entry), '解析出来的入口应该是绝对路径：' + GATEWAY.entry);
  } else {
    assert.equal(GATEWAY.entrySource, 'none');
    assert.equal(GATEWAY.entry, '');
  }
});

test('rea-gateway: gatewayStatus 覆盖不会写回 GATEWAY', async () => {
  const before = JSON.stringify(GATEWAY);
  const s = gatewayStatus({ status: 'ok', entry: '/tmp/x.mjs' });
  assert.equal(s.status, 'ok');
  assert.equal(s.entry, '/tmp/x.mjs');
  assert.equal(s.mode, 'gateway', '没覆盖的字段保留默认值');
  assert.equal(JSON.stringify(GATEWAY), before, 'GATEWAY 是模块级常量，不许被一次调用改掉');
  assert.equal(GATEWAY.status, 'unknown');
});

test('rea-gateway: REA_LITE_PROXY 生效时 configured 为 true 且 entrySource 指向 env', async () => {
  // 模块级 resolveReaGateway() 在 import 时就跑了，所以只能起子进程验证。
  const fixture = pathToFileURL(path.join(REPO, 'packages', 'adapters', 'rea-gateway', 'src', 'index.mjs')).href;
  const target = path.join(REPO, 'apps', 'mcp-server', 'src', 'health.mjs');
  const script = 'const m = await import(' + JSON.stringify(fixture) + '); console.log(JSON.stringify({ entry: m.GATEWAY.entry, source: m.GATEWAY.entrySource, configured: m.GATEWAY.configured }));';
  const env = { ...process.env, REA_LITE_PROXY: target };
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { env, cwd: REPO });
  const out = JSON.parse(stdout.trim());
  assert.equal(out.configured, true);
  assert.equal(out.source, 'env:REA_LITE_PROXY');
  assert.ok(out.entry.endsWith(path.join('apps', 'mcp-server', 'src', 'health.mjs')));
});

// ---- rea-v8-inspector ----

function withInspector(routes, fn) {
  const server = http.createServer((req, res) => {
    const body = routes[req.url];
    if (body === undefined) { res.statusCode = 404; res.end('{}'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', async () => {
      const base = '127.0.0.1:' + server.address().port;
      try { resolve(await fn(base)); } catch (e) { reject(e); } finally { server.close(); }
    });
  });
}

test('rea-v8-inspector: /json/list 只留 type=node，并把 ws URL 带出来', async () => withInspector({
  '/json/list': [
    { id: 'a', type: 'node', title: 'node[123]', webSocketDebuggerUrl: 'ws://127.0.0.1:9339/a', description: 'daemon', devtoolsFrontendUrl: '/devtools/a' },
    { id: 'b', type: 'page', title: 'tab', webSocketDebuggerUrl: 'ws://127.0.0.1:9339/b' },
    { id: 'c', type: 'node', title: 'worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9339/c' },
  ],
}, async (base) => {
  const targets = await discoverInspectTargets(base);
  assert.deepEqual(targets.map((t) => t.id), ['a', 'c'], 'page 类型必须被滤掉；只留 node');
  assert.deepEqual(Object.keys(targets[0]).sort(), ['description', 'devtoolsFrontendUrl', 'id', 'title', 'webSocketDebuggerUrl']);
  assert.equal(targets[0].webSocketDebuggerUrl, 'ws://127.0.0.1:9339/a');
}));

test('rea-v8-inspector: /json/version 把 CDP 的字段名翻译过来', async () => withInspector({
  '/json/version': { Browser: 'Chrome/159.0.8154.6', 'Protocol-Version': '1.3', type: 'node', 'V8-Version': '15.9.128.1' },
}, async (base) => {
  const v = await inspectVersion(base);
  assert.deepEqual(v, { browser: 'Chrome/159.0.8154.6', protocolVersion: '1.3', type: 'node' });
}));

test('rea-v8-inspector: 端点不在时明确失败，不返回空数组冒充"没有目标"', async () => {
  // 空数组和连不上是两件事：前者说明 inspector 起来了但没有 node 目标，
  // 后者说明根本没人监听。混成一个结果，排查会从错误的方向开始。
  await withInspector({}, async (base) => {
    await assert.rejects(() => discoverInspectTargets(base));
    await assert.rejects(() => inspectVersion(base));
  });
});
