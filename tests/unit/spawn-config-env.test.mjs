// 配置 → 子进程环境变量 的契约测试（v2.0.0 / 子进程策略）
//
// 与 net-config-env.test.mjs 同一个理由：config/default.json 是用户唯一会碰的地方，
// 而策略要序列化一次才到得了子进程。映射错位不报任何错 —— 子进程会照着一个
// 父进程从未校验过的策略运行，在 trace 里看起来完全正常。这里钉四件事：
//   1. 缺省必须落在 deny（拦），不能让没配置的人意外获得 spawn 能力。
//   2. mode 是封闭枚举：拼错的写法不许被「猜」成某个档位，猜对了是运气，猜错了是洞。
//   3. 数字项收到 NaN 时保留原值：NaN 一路穿到 budgetLeft() 会变成「永远拒」或「永远放」。
//   4. JRL_SPAWN_DEPTH 由父进程写死为 0，代数只由 broker 自己往上加。

import { test } from 'node:test';
import assert from 'node:assert';
import { applyEnvOverrides } from '../../packages/config-loader/src/index.mjs';
import { buildSpawnEnv, normalizeSpawnMode } from '../../apps/runtime-host/src/index.mjs';

function withEnv(pairs, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(pairs)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const k of Object.keys(pairs)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

function fresh() {
  return {
    runtime: {},
    trace: {},
    rea: {},
    net: { allowLoopback: true, native: true },
    spawn: { mode: 'deny', maxDepth: 1, maxSpawns: 4, allowNode: true },
  };
}

test('spawn env: 空配置落成 deny / 1 / 4 / 1，不配置不给能力', () => {
  const env = buildSpawnEnv();
  assert.equal(env.JRL_SPAWN_MODE, 'deny');
  assert.equal(env.JRL_SPAWN_MAX_DEPTH, '1');
  assert.equal(env.JRL_SPAWN_MAX_SPAWNS, '4');
  assert.equal(env.JRL_SPAWN_ALLOW_NODE, '1');
  assert.equal(env.JRL_SPAWN_DEPTH, '0');
});

test('spawn env: 四个字段逐个透传', () => {
  const env = buildSpawnEnv({ mode: 'supervise', maxDepth: 2, maxSpawns: 6, allowNode: false });
  assert.equal(env.JRL_SPAWN_MODE, 'supervise');
  assert.equal(env.JRL_SPAWN_MAX_DEPTH, '2');
  assert.equal(env.JRL_SPAWN_MAX_SPAWNS, '6');
  assert.equal(env.JRL_SPAWN_ALLOW_NODE, '0');
});

test('spawn env: allowNode 只有显式 false 才是关', () => {
  assert.equal(buildSpawnEnv({ allowNode: true }).JRL_SPAWN_ALLOW_NODE, '1');
  assert.equal(buildSpawnEnv({ allowNode: false }).JRL_SPAWN_ALLOW_NODE, '0');
  assert.equal(buildSpawnEnv({}).JRL_SPAWN_ALLOW_NODE, '1');
});

test('spawn env: mode 非法值 fail closed 到 deny，绝不猜', () => {
  for (const bad of ['supervised', 'Deny', 'allow', 'on', 'true', '', null, undefined, 1, {}]) {
    assert.equal(normalizeSpawnMode(bad), 'deny', String(bad) + ' 必须落 deny');
    assert.equal(buildSpawnEnv({ mode: bad }).JRL_SPAWN_MODE, 'deny', String(bad) + ' 必须落 deny');
  }
});

test('spawn env: mode 大小写与首尾空白归一', () => {
  assert.equal(normalizeSpawnMode('  SUPERvise '), 'supervise');
  assert.equal(normalizeSpawnMode(' Deny\t'), 'deny');
  assert.equal(buildSpawnEnv({ mode: 'Supervise' }).JRL_SPAWN_MODE, 'supervise');
});

test('spawn env: JS_RUNTIME_SPAWN_MODE 覆盖 JSON 里的值', () => {
  withEnv({ JS_RUNTIME_SPAWN_MODE: 'supervise' }, () => {
    const cfg = applyEnvOverrides(fresh());
    assert.equal(cfg.spawn.mode, 'supervise');
  });
});

test('spawn env: 非法 JS_RUNTIME_SPAWN_MODE 保留 JSON 原值，不写进配置', () => {
  withEnv({ JS_RUNTIME_SPAWN_MODE: 'allow' }, () => {
    const cfg = applyEnvOverrides(fresh());
    assert.equal(cfg.spawn.mode, 'deny', '认不出的写法必须原地保留，不能变成允许');
  });
  // 反过来也要成立：原本是 supervise，被写成 allow 之后不该被降级。
  withEnv({ JS_RUNTIME_SPAWN_MODE: 'allow' }, () => {
    const base = fresh();
    base.spawn.mode = 'supervise';
    assert.equal(applyEnvOverrides(base).spawn.mode, 'supervise');
  });
});

test('spawn env: 数字项收到 NaN 时保留原值，不把 NaN 传下去', () => {
  withEnv({ JS_RUNTIME_SPAWN_MAX_SPAWNS: 'abc', JS_RUNTIME_SPAWN_MAX_DEPTH: '' }, () => {
    const cfg = applyEnvOverrides(fresh());
    assert.equal(cfg.spawn.maxSpawns, 4);
    assert.equal(cfg.spawn.maxDepth, 1);
  });
  withEnv({ JS_RUNTIME_SPAWN_MAX_SPAWNS: '9', JS_RUNTIME_SPAWN_MAX_DEPTH: '3' }, () => {
    const cfg = applyEnvOverrides(fresh());
    assert.equal(cfg.spawn.maxSpawns, 9);
    assert.equal(cfg.spawn.maxDepth, 3);
  });
});

test('spawn env: allowNode 走 envBool，认开关写法', () => {
  withEnv({ JS_RUNTIME_SPAWN_ALLOW_NODE: 'false' }, () => {
    assert.equal(applyEnvOverrides(fresh()).spawn.allowNode, false);
  });
  withEnv({ JS_RUNTIME_SPAWN_ALLOW_NODE: 'true' }, () => {
    assert.equal(applyEnvOverrides(fresh()).spawn.allowNode, true);
  });
  withEnv({ JS_RUNTIME_SPAWN_ALLOW_NODE: undefined }, () => {
    assert.equal(applyEnvOverrides(fresh()).spawn.allowNode, true);
  });
});
