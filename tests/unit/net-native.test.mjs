// 原生模块出口的契约测试（P4 / v1.3.0）
//
// 这一层要钉住的不是「有没有记录」，而是四件容易做错的事：
//   1. 拒绝必须按该层自己的失败方式失败：同步 API 抛错、回调 API 走回调、Promise API reject。
//      全都改成抛错的话，只用回调写法的样本会在 try 之外崩溃，那也不是它本来会遇到的失败。
//   2. 一次 http 请求只能产生一条判定。http.request 内部会同步触发 socket.connect，
//      quiet 窗口没压住的话，同一次请求会在审计里出现两条、理由还不一样。
//   3. 回环与 IP 字面量不算外联，block 模式下必须放行。拦它换不到安全收益，只会打断本地 IPC。
//   4. 装不上/关掉时不能让沙箱起不来，也不能伪造任何对象。

import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { installNetObserver } from '../../packages/net-observer/src/index.mjs';
import { installNativeHooks } from '../../packages/net-observer/src/native.mjs';
import { BLOCK_CODE, isLoopbackTarget } from '../../packages/net-observer/src/policy.mjs';

function harness(config) {
  const events = [];
  const net = installNetObserver({
    config,
    emit: (target, property, type, status, details) => events.push({ target, property, type, status, details }),
    log: () => {},
  });
  return { net, events };
}

const blockedDetails = (events) => events.filter((e) => e.details && e.details.action === 'blocked').map((e) => e.details);

const BLOCK_ALL = { mode: 'block', allowHosts: [], sensitiveKeys: [], maxRequests: 50 };

// ---------------- net ----------------

test('native: block 下 net.connect 同步抛错，错误带协议层', () => {
  const h = harness(BLOCK_ALL);
  try {
    let err = null;
    try { net.connect(80, 'evil.test'); } catch (e) { err = e; }
    assert.ok(err, 'net.connect 在 block 下必须同步抛（它的失败方式就是 throw）');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.protocol, 'net');
    assert.equal(err.host, 'evil.test');
    const d = blockedDetails(h.events);
    assert.equal(d.length, 1);
    assert.equal(d[0].protocol, 'net');
    assert.equal(d[0].reason, 'allowlist_empty');
    assert.equal(h.net.stats.nativeBlocked, 1);
  } finally { h.net.uninstall(); }
});

test('native: net.createConnection 与 net.connect 是同一函数，两个名字都被覆盖', () => {
  const h = harness(BLOCK_ALL);
  try {
    assert.equal(net.connect, net.createConnection, 'patch 后两者仍须指向同一函数，否则换个名字就绕过');
    let err = null;
    try { net.createConnection({ host: 'evil.test', port: 80 }); } catch (e) { err = e; }
    assert.ok(err);
    assert.equal(err.code, BLOCK_CODE);
  } finally { h.net.uninstall(); }
});

test('native: block 下回环放行，连不上是网络自己的事', async () => {
  const h = harness(BLOCK_ALL);
  try {
    const err = await new Promise((resolve) => {
      const s = net.connect(1, '127.0.0.1');
      s.on('error', resolve);
      s.on('connect', () => resolve(null));
    });
    assert.ok(err, '端口 1 本来就没人听，应当连接失败');
    assert.notEqual(err.code, BLOCK_CODE, '回环不该被策略拦，失败必须来自网络层');
    assert.equal(h.net.stats.nativeBlocked, 0);
    assert.equal(blockedDetails(h.events).length, 0);
    assert.equal(h.net.stats.nativeRequests, 1);
  } finally { h.net.uninstall(); }
});

test('native: block 下 IP 字面量不算回环，照常被拦', () => {
  // 这一条是防后门的：把域名换成它解析出的 IP，是最省事的绕过方式。
  // 曾经 policy 把「所有 IPv4 字面量」当成「无 DNS 外联 = 无害」，结论恰好反了 ——
  // 不查 DNS 的直连恰恰是最纯粹的外联，放宽它等于让白名单形同虚设。
  const h = harness(BLOCK_ALL);
  try {
    let err = null;
    try { net.connect(80, '192.0.2.1'); } catch (e) { err = e; }
    assert.ok(err, 'TEST-NET-1 是保留地址，但在策略里它是外联，必须拦');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.host, '192.0.2.1');
    assert.equal(blockedDetails(h.events)[0].reason, 'allowlist_empty');
  } finally { h.net.uninstall(); }
});

test('policy: isLoopbackTarget 只认回环，不认其它 IP 字面量', () => {
  assert.equal(isLoopbackTarget('localhost'), true);
  assert.equal(isLoopbackTarget('api.localhost'), true);
  assert.equal(isLoopbackTarget('127.0.0.1'), true);
  assert.equal(isLoopbackTarget('127.9.9.9'), true, '整个 127/8 都是回环');
  assert.equal(isLoopbackTarget('::1'), true);
  assert.equal(isLoopbackTarget('[::1]:8080'), true);
  assert.equal(isLoopbackTarget('0.0.0.0'), true);
  assert.equal(isLoopbackTarget('192.0.2.1'), false);
  assert.equal(isLoopbackTarget('8.8.8.8'), false);
  assert.equal(isLoopbackTarget('example.com'), false);
  assert.equal(isLoopbackTarget(''), false);
});

// ---------------- http / https ----------------

test('native: block 下 http.request 同步抛错，且只产生一条判定', () => {
  const h = harness(BLOCK_ALL);
  try {
    let err = null;
    try {
      const req = http.request({ host: 'evil.test', port: 80, path: '/x' });
      req.on('error', () => {});
      req.end();
    } catch (e) { err = e; }
    assert.ok(err, 'http.request 在 block 下必须抛');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.protocol, 'http');
    // http.request 内部会同步触发 socket.connect。quiet 窗口没压住的话这里会是 2。
    assert.equal(h.net.stats.nativeRequests, 1, '一次请求只能有一条判定，实际 ' + h.net.stats.nativeRequests);
    assert.equal(blockedDetails(h.events).length, 1);
  } finally { h.net.uninstall(); }
});

test('native: block 下 http.get 也走同一条判定（不依赖 request 的内部委托）', () => {
  const h = harness(BLOCK_ALL);
  try {
    let err = null;
    try { http.get('http://evil.test/y', () => {}); } catch (e) { err = e; }
    assert.ok(err);
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.protocol, 'http');
    const d = blockedDetails(h.events);
    assert.equal(d.length, 1);
    assert.equal(d[0].host, 'evil.test');
  } finally { h.net.uninstall(); }
});

// ---------------- dns ----------------

test('native: block 下 dns.lookup 把错误交给回调，而不是同步抛', async () => {
  const h = harness(BLOCK_ALL);
  try {
    let threw = null;
    const err = await new Promise((resolve) => {
      try {
        dns.lookup('evil.test', (e) => resolve(e));
      } catch (e) {
        threw = e;
        resolve(null);
      }
    });
    assert.equal(threw, null, '回调式 API 不能在调用点同步抛');
    assert.ok(err, '错误必须经回调送达');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.protocol, 'dns');
    assert.equal(h.net.stats.nativeBlocked, 1);
  } finally { h.net.uninstall(); }
});

test('native: block 下 dns.promises 的 lookup 返回 rejected promise', async () => {
  const h = harness(BLOCK_ALL);
  try {
    const p = dnsPromises.lookup('evil.test');
    assert.ok(p && typeof p.then === 'function');
    let err = null;
    try { await p; } catch (e) { err = e; }
    assert.ok(err, '必须 reject');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.protocol, 'dns.promises');
  } finally { h.net.uninstall(); }
});

test('native: dns 在 block 下不区分解析方法，resolve4 一样拦', async () => {
  const h = harness(BLOCK_ALL);
  try {
    let err = null;
    await new Promise((resolve) => {
      dns.resolve4('evil.test', (e) => { err = e; resolve(); });
    });
    assert.ok(err);
    assert.equal(err.code, BLOCK_CODE);
    // 错误消息里要能看出是哪一层拒的：dns 与 dns.promises 在审计里必须区分得开。
    assert.ok(err.message.includes('dns'), '错误消息应点明协议层，实际: ' + err.message);
  } finally { h.net.uninstall(); }
});

// ---------------- observe 模式必须放行 ----------------

test('native: observe 模式下记录但放行，连接失败来自网络层', async () => {
  const h = harness({ mode: 'observe', passthrough: false, allowHosts: [], sensitiveKeys: [], maxRequests: 50 });
  try {
    const err = await new Promise((resolve) => {
      const s = net.connect(1, '127.0.0.1');
      s.on('error', resolve);
      s.on('connect', () => resolve(null));
    });
    assert.ok(err);
    assert.notEqual(err.code, BLOCK_CODE, 'observe 不拦');
    assert.equal(h.net.stats.nativeRequests, 1);
    assert.equal(h.net.stats.nativeBlocked, 0);
    assert.equal(h.events.filter((e) => e.details && e.details.action === 'blocked').length, 0);
  } finally { h.net.uninstall(); }
});

// ---------------- 开关与卸载 ----------------

test('native: native=false 时不挂任何原生出口，也不伪造它们', () => {
  const before = http.request;
  const h = harness(Object.assign({}, BLOCK_ALL, { native: false }));
  try {
    assert.equal(h.net.stats.nativeHooked.http, undefined, '关掉时不该报告 hooked');
    assert.equal(http.request, before, '模块导出必须保持原样');
    let err = null;
    try { net.connect(1, '127.0.0.1').on('error', () => {}); } catch (e) { err = e; }
    assert.equal(err, null, '没挂 hook 就不该有策略错误');
    assert.equal(h.net.stats.nativeRequests, 0);
  } finally { h.net.uninstall(); }
});

test('native: 可以只挂指定协议', () => {
  const h = harness(Object.assign({}, BLOCK_ALL, { native: ['dns'] }));
  try {
    assert.equal(h.net.stats.nativeHooked.dns, true);
    assert.equal(h.net.stats.nativeHooked.http, false);
    let err = null;
    try { net.connect(1, '127.0.0.1').on('error', () => {}); } catch (e) { err = e; }
    assert.equal(err, null, 'net 没挂，就不该被拦');
  } finally { h.net.uninstall(); }
});

test('native: uninstall 把每个被改过的导出还原', () => {
  const before = { request: http.request, get: http.get, connect: net.connect, lookup: dns.lookup };
  const hooks = installNativeHooks({ guard: () => null, log: () => {} });
  assert.notEqual(http.request, before.request, '装上时应是包装函数');
  assert.notEqual(dns.lookup, before.lookup);
  hooks.uninstall();
  assert.equal(http.request, before.request);
  assert.equal(http.get, before.get);
  assert.equal(net.connect, before.connect);
  assert.equal(dns.lookup, before.lookup);
  // 二次卸载不能抛
  hooks.uninstall();
});

test('native: guard 抛异常时 hook 仍还原（不留半包装状态）', () => {
  const before = http.request;
  const hooks = installNativeHooks({
    guard: () => { throw new Error('guard exploded'); },
    log: () => {},
  });
  try {
    let err = null;
    try { http.request({ host: '127.0.0.1', port: 1 }).on('error', () => {}); } catch (e) { err = e; }
    assert.ok(err, 'guard 自己炸了，调用方也必须收到错误而不是静默放行');
  } finally { hooks.uninstall(); }
  assert.equal(http.request, before);
});
// ---------------- property 格式 ----------------

// property 是审计记录里唯一给人读的字段，原生层的 method 允许为空。
// 曾经用 rec.method + ' ' + rec.url 拼，空 method 会留下前导空格（" tcp://..."），
// 下游按空格切分谓词时会拿到一个空串。这里钉死两种形态，避免以后又被拼回去。
test('native: 空 method 不产生前导空格，非空 method 保持「谓词 目标」', () => {
  const h = harness(BLOCK_ALL);
  try {
    try { net.connect(80, 'evil.test'); } catch (_) {}
    try { http.request({ host: 'evil.test', port: 80 }); } catch (_) {}
    const props = h.events.map((e) => e.property);
    const netProp = props.find((p) => p.indexOf('tcp://') >= 0);
    const httpProp = props.find((p) => p.indexOf('http://') >= 0);
    assert.ok(netProp, 'net.connect 必须留下一条属性');
    assert.equal(netProp, netProp.trim(), 'property 不得带前导或尾随空格');
    assert.equal(netProp.indexOf(' '), -1, 'net 没有谓词，属性里就该只有目标');
    assert.ok(httpProp && httpProp.startsWith('GET '), 'http 的谓词必须保留');
  } finally { h.net.uninstall(); }
});