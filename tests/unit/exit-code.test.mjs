// 回归护栏：沙箱不可用时 demo 必须以非零退出码失败。
// 旧版 scripts/run-demo.mjs 只 `process.exit(review.pass ? 0 : 1)`，
// 沙箱挂掉时策略审核照样 pass，于是 CI 拿到 exit 0 —— 绿灯谎言。
// 这个测试就是防止有人把那行改回去。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DEMO = path.join(ROOT, 'scripts/run-demo.mjs');

function runDemo(extraEnv) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, extraEnv || {});
    const child = spawn(process.execPath, [DEMO], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => resolve({ code: null, stdout, stderr, error: e.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// 一个确定不存在的 powershell 路径：probeSandbox() 会 spawn 失败，
// runInSandbox() 因此返回 sandbox:'unavailable'，任务状态变 failed。
const MISSING_PS = path.join(ROOT, 'tests/fixtures/__no_such_powershell__.exe');

test('demo exits non-zero when the sandbox is unavailable', async () => {
  const r = await runDemo({ JRL_POWERSHELL: MISSING_PS });
  assert.equal(r.code, 1, 'expected exit 1, got ' + r.code + '\nstdout:\n' + r.stdout + '\nstderr:\n' + r.stderr);
  assert.match(r.stdout, /task status: failed/, 'demo should report a failed task');
  assert.match(r.stderr, /sandbox_unavailable/, 'demo should name the sandbox as the reason');
});

test('demo exits zero when degraded mode is explicitly allowed', async () => {
  const r = await runDemo({ JRL_POWERSHELL: MISSING_PS, JLR_ALLOW_DEGRADED: '1' });
  assert.equal(r.code, 0, 'expected exit 0 in degraded mode, got ' + r.code + '\nstderr:\n' + r.stderr);
  assert.match(r.stderr, /JLR_ALLOW_DEGRADED=1/, 'degraded run must say so on stderr');
  assert.match(r.stderr, /degraded path/, 'degraded run must be labelled as the degraded path');
});
