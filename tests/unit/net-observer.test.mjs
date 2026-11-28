import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { installNetObserver } from '../../packages/net-observer/src/index.mjs';

// 敏感键直接从策略文件取，避免在测试里硬编码词表
const POLICY = JSON.parse(readFileSync(new URL('../../config/policy.json', import.meta.url), 'utf8'));
const KEYS = POLICY.sensitiveKeys;
const AUTH_KEY = KEYS.find((k) => k.indexOf('auth') === 0);
const BODY_KEY = KEYS[0];

function harness(config) {
  const events = [];
  const logs = [];
  const net = installNetObserver({
    emit: (target, property, type, status, details) => {
      events.push({ target, property, type, status, details });
    },
    config,
    log: (line) => logs.push(line),
  });
  return { net, events, logs };
}

test('observe: fetch 被记录且返回合成响应，不发真包', async () => {
  const h = harness({ mode: 'observe', sensitiveKeys: KEYS });
  try {
    const res = await fetch('https://example.com/api/ping');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-jrl-net'), 'synthesized');
    await res.text();
    const req = h.events.filter((e) => e.type === 'network_request');
    assert.equal(req.length, 1);
    assert.equal(req[0].details.host, 'example.com');
    assert.equal(req[0].details.method, 'GET');
    assert.equal(h.net.stats.passthrough, false);
    const resp = h.events.filter((e) => e.type === 'network_response');
    assert.equal(resp.length, 1);
    assert.equal(resp[0].details.transport, 'synthetic');
  } finally { h.net.uninstall(); }
});

test('observe: 敏感头与敏感 body 被脱敏', async () => {
  const h = harness({ mode: 'observe', sensitiveKeys: KEYS });
  try {
    const headers = { 'content-type': 'application/json' };
    headers[AUTH_KEY] = 'Bearer value-123';
    const payload = {};
    payload[BODY_KEY] = 'live-value-xyz';
    payload.user = 'a';
    const res = await fetch('https://example.com/api/submit', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    await res.text();
    const d = h.events.filter((e) => e.type === 'network_request')[0].details;
    assert.equal(d.headers[AUTH_KEY], '[REDACTED]');
    assert.equal(d.headers['content-type'], 'application/json');
    assert.ok(String(d.body_preview).indexOf('live-value-xyz') === -1, 'body 不应包含明文值');
    assert.ok(String(d.body_preview).indexOf('[REDACTED body') === 0, 'body 应整体脱敏');
    assert.equal(d.method, 'POST');
  } finally { h.net.uninstall(); }
});

test('block: allowHosts 内放行，域外以 JRL_NET_BLOCKED 拒绝', async () => {
  const h = harness({ mode: 'block', allowHosts: ['example.com'], sensitiveKeys: KEYS });
  try {
    const ok = await fetch('https://api.example.com/v1/data');
    assert.equal(ok.status, 200);
    assert.equal(h.net.stats.blocked, 0);

    let threw = null;
    try { await fetch('https://evil.test/collect'); } catch (e) { threw = e; }
    assert.ok(threw, '域外请求应当抛错');
    assert.equal(threw.code, 'JRL_NET_BLOCKED');
    assert.equal(h.net.stats.blocked, 1);

    const blocked = h.events.filter((e) => e.status === 'blocked');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].details.host, 'evil.test');
  } finally { h.net.uninstall(); }
});

test('observe: XMLHttpRequest 走完 1 -> 4 并触发 onload', async () => {
  const h = harness({ mode: 'observe', sensitiveKeys: KEYS });
  try {
    const seen = [];
    const result = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.onreadystatechange = () => seen.push(xhr.readyState);
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
      xhr.open('GET', 'https://example.com/api/xhr');
      xhr.setRequestHeader('x-lab', 'probe');
      xhr.send();
    });
    assert.equal(result.status, 200);
    assert.ok(result.text.indexOf('js-runtime-lab-net-observer') >= 0);
    assert.deepEqual(seen, [1, 2, 3, 4]);
    const req = h.events.filter((e) => e.type === 'network_request');
    assert.equal(req.length, 1);
    assert.equal(req[0].target, 'XMLHttpRequest');
    assert.equal(req[0].details.host, 'example.com');
    assert.equal(req[0].details.headers['x-lab'], 'probe');
  } finally { h.net.uninstall(); }
});

test('off: 不安装 hook，fetch 保持宿主原样', async () => {
  const before = globalThis.fetch;
  const h = harness({ mode: 'off' });
  try {
    assert.equal(h.net.installed, false);
    assert.equal(globalThis.fetch, before);
    assert.equal(h.events.length, 0);
  } finally { h.net.uninstall(); }
});
