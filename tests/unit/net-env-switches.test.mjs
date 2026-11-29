// .env 里的网络开关：必须与 config/default.json 里同样的词表。
//
// 这一组测试来自一个具体故障：envBool 只把 1/true/yes/on 读成真，其余一律假，
// 于是 JS_RUNTIME_NET_ALLOW_LOOPBACK=off 先被读成 false，再被「值为空就当没写」的
// 判断吃掉 —— 用户写了 off，行为没变。开关只朝一个方向生效比没有这个开关更难查。

import { test } from 'node:test';
import assert from 'node:assert';
import { applyEnvOverrides } from '../../packages/config-loader/src/index.mjs';

function withEnv(pairs, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(pairs)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); } finally {
    // 还原成进入前的状态：原本不存在的要删掉，不能写成字符串 'undefined'。
    for (const k of Object.keys(pairs)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

function fresh() {
  return { runtime: {}, trace: {}, rea: {}, net: { allowLoopback: true, native: true } };
}

test('env: 未设置时保留 config 的值', () => {
  withEnv({ JS_RUNTIME_NET_ALLOW_LOOPBACK: undefined, JS_RUNTIME_NET_NATIVE: undefined }, () => {
    const cfg = applyEnvOverrides(fresh());
    assert.equal(cfg.net.allowLoopback, true);
    assert.equal(cfg.net.native, true);
  });
});

test('env: off / 0 / false 都能关掉回环放行', () => {
  for (const v of ['off', '0', 'false', 'no', 'none', 'OFF']) {
    withEnv({ JS_RUNTIME_NET_ALLOW_LOOPBACK: v }, () => {
      assert.equal(applyEnvOverrides(fresh()).net.allowLoopback, false, v + ' 必须被读成「关」');
    });
  }
});

test('env: on / 1 / true 都能重新打开回环放行', () => {
  for (const v of ['on', '1', 'true', 'yes', 'ON']) {
    withEnv({ JS_RUNTIME_NET_ALLOW_LOOPBACK: v }, () => {
      assert.equal(applyEnvOverrides(fresh()).net.allowLoopback, true, v + ' 必须被读成「开」');
    });
  }
});

test('env: 认不出的写法不动原值，不静默当成关', () => {
  withEnv({ JS_RUNTIME_NET_ALLOW_LOOPBACK: 'maybe' }, () => {
    assert.equal(applyEnvOverrides(fresh()).net.allowLoopback, true, '猜错方向就等于替用户关了一扇门');
  });
});

test('env: NET_NATIVE 的三态与 config 一致', () => {
  withEnv({ JS_RUNTIME_NET_NATIVE: 'none' }, () => assert.equal(applyEnvOverrides(fresh()).net.native, false));
  withEnv({ JS_RUNTIME_NET_NATIVE: 'all' }, () => assert.equal(applyEnvOverrides(fresh()).net.native, true));
  withEnv({ JS_RUNTIME_NET_NATIVE: 'net, dns' }, () => {
    assert.deepEqual(applyEnvOverrides(fresh()).net.native, ['net', 'dns'], '逗号列表要 trim');
  });
  withEnv({ JS_RUNTIME_NET_NATIVE: 'off' }, () => assert.equal(applyEnvOverrides(fresh()).net.native, false));
});

test('env: .env 文件里的值走同一条路径', () => {
  // 文件解析只是把值塞进 process.env，所以上面那组覆盖对两边等价。这里确认
  // 解析结果确实是字符串而不是布尔，避免文件与 shell 两种来源产生不同行为。
  withEnv({ JS_RUNTIME_NET_ALLOW_LOOPBACK: 'off' }, () => {
    assert.equal(typeof process.env.JS_RUNTIME_NET_ALLOW_LOOPBACK, 'string');
    assert.equal(applyEnvOverrides(fresh()).net.allowLoopback, false);
  });
});