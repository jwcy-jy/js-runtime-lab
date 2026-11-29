// 配置 → 子进程环境变量 的契约测试（P4 / v1.3.0）
//
// 为什么值得单独测：config/default.json 是用户唯一会碰的地方，而这些开关要经过
// 一次序列化才到子进程。映射错了不会报任何错 —— /policies 接口会照实汇报一个
// 子进程其实没执行的策略，比彻底不生效更难发现。所以这里钉死四件事：
//   1. 缺省值必须是宽松侧（observe/off、放行回环、挂全部协议），不能让没配置的人突然被拦。
//   2. allowLoopback 只有显式 false 才关：字符串 'false' 或 0 这类手写值不能误判成关。
//   3. native 的三种书写形式（true/false/数组）都要落到子进程认识的字符串。
//   4. 空数组不等于 true：显式要求挂零个协议，就该一个都不挂。

import { test } from 'node:test';
import assert from 'node:assert';
import { buildNetEnv, nativeSwitchToEnv } from '../../apps/runtime-host/src/index.mjs';

test('net env: 空配置落成宽松默认，不会让没配策略的人被拦', () => {
  const env = buildNetEnv();
  assert.equal(env.JRL_NET_MODE, 'off');
  assert.equal(env.JRL_NET_PASSTHROUGH, '0');
  assert.equal(env.JRL_NET_ALLOW_HOSTS, '');
  assert.equal(env.JRL_NET_ALLOW_LOOPBACK, '1');
  assert.equal(env.JRL_NET_NATIVE, 'all');
  assert.equal(env.JRL_NET_MAX_REQUESTS, '200');
  assert.equal(env.JRL_NET_MAX_BODY_BYTES, '2048');
});

test('net env: mode 与白名单原样透传，顺序不变', () => {
  const env = buildNetEnv({ mode: 'block', allowHosts: ['b.test', 'a.test'] });
  assert.equal(env.JRL_NET_MODE, 'block');
  assert.equal(env.JRL_NET_ALLOW_HOSTS, 'b.test,a.test');
});

test('net env: allowLoopback 只有显式 false 才关', () => {
  assert.equal(buildNetEnv({ allowLoopback: false }).JRL_NET_ALLOW_LOOPBACK, '0');
  assert.equal(buildNetEnv({ allowLoopback: true }).JRL_NET_ALLOW_LOOPBACK, '1');
  assert.equal(buildNetEnv({}).JRL_NET_ALLOW_LOOPBACK, '1');
  // 手写 json 里常见的字符串写法必须与布尔等价。早先只判 === false，
  // 于是 allowLoopback: "false" 被当成「开」—— 配置写得很清楚，行为却相反。
  assert.equal(buildNetEnv({ allowLoopback: 'false' }).JRL_NET_ALLOW_LOOPBACK, '0');
  assert.equal(buildNetEnv({ allowLoopback: 'off' }).JRL_NET_ALLOW_LOOPBACK, '0');
  assert.equal(buildNetEnv({ allowLoopback: '0' }).JRL_NET_ALLOW_LOOPBACK, '0');
});

test('net env: native 的 true / false / 数组三种写法都能落到字符串', () => {
  assert.equal(nativeSwitchToEnv(true), 'all');
  assert.equal(nativeSwitchToEnv(undefined), 'all');
  assert.equal(nativeSwitchToEnv(false), 'none');
  assert.equal(nativeSwitchToEnv(['net', 'dns']), 'net,dns');
  assert.equal(buildNetEnv({ native: false }).JRL_NET_NATIVE, 'none');
  assert.equal(buildNetEnv({ native: ['http'] }).JRL_NET_NATIVE, 'http');
});

test('net env: 空数组表示一个都不挂，不退化成 all', () => {
  // 写错成 native:[ ] 的人要的是「全关」，给他 all 就等于把整层又打开了。
  assert.equal(nativeSwitchToEnv([]), 'none');
  assert.equal(nativeSwitchToEnv(['', '  ']), 'none');
});

test('net env: 产出只含字符串，可直接塞进子进程环境', () => {
  const env = buildNetEnv({ mode: 'block', allowHosts: ['a.test'], maxRequests: 7, native: ['net'] });
  for (const [k, v] of Object.entries(env)) {
    assert.equal(typeof v, 'string', k + ' 必须是字符串，否则子进程会读到 "undefined"');
  }
  assert.equal(env.JRL_NET_MAX_REQUESTS, '7');
});