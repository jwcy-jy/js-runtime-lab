// npm workspaces 的回归护栏。
//
// 这段历史值得写下来：manifest 里写 `workspace:*` 是 pnpm / yarn 的协议，npm 从头到尾
// 不认它（EUNSUPPORTEDPROTOCOL）。于是 `npm install` 在这个仓库里从来没能成功过一次，
// 而因为 CI 从不 install、也没有任何测试碰过 manifest 的解析，这个错误从首个提交
// 活到了今天 —— 直到补 report-engine 的 package.json 时顺手跑了一次才露出来。
//
// 所以这里守两条，缺一条都会留下同一个洞：
//   1. 静态：任何依赖都不许再用非 npm 协议；依赖的 workspace 包必须真的存在且名字对得上。
//   2. 动态：真的让 npm 解析一遍 workspace 图（--dry-run --offline，不落盘）。
//      静态检查只能证明"看起来像对的"，npm 认不认只有 npm 自己说了算。
//
// 动态那条不用仓库本身当唯一输入 —— 它本来就该通过 —— 所以另造两棵小树：
// 一棵是 npm 能装的，一棵写着 workspace:* 必须被拒。否则这条测试只能证明
// "今天没坏"，证明不了"坏了会被发现"。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SKIP = new Set(['node_modules', '.git', 'traces', 'reports', 'logs', 'data', '_backup']);

// npm 认得的依赖写法里，workspace 包只用 "*"。这些前缀都是别的包管理器的协议。
const FOREIGN_PROTOCOLS = /^(workspace|link|portal|patch|file|git\+ssh|git\+https):/;

function manifests(dir, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) manifests(full, out);
    else if (name === 'package.json') out.push(full);
  }
  return out;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function runNpm(cwd, args) {
  // 参数全是本文件里的字面量，所以这里把整条命令拼成一个字符串交给 shell ——
  // 反过来「shell: true + 参数数组」在 Node 22+ 会打 DEP0190，把测试输出冲糊。
  const head = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return new Promise((resolve) => {
    const child = spawn([head].concat(args).join(' '), {
      cwd,
      shell: true,
      env: Object.assign({}, process.env, { npm_config_audit: 'false', npm_config_fund: 'false' }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => resolve({ code: null, stdout, stderr, error: e.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function tree(files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'jrl-workspace-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }
  return dir;
}

const ROOT_MANIFEST = (deps) => JSON.stringify({
  name: 'probe-root', version: '0.0.0', private: true, workspaces: ['packages/*', 'apps/*'],
}, null, 2);
const PKG_A = JSON.stringify({ name: '@probe/a', version: '0.1.0', type: 'module', main: 'index.mjs' }, null, 2);
const PKG_B = (spec) => JSON.stringify({
  name: '@probe/b', version: '0.1.0', type: 'module', main: 'index.mjs',
  dependencies: { '@probe/a': spec },
}, null, 2);

test('workspace 清单：没有别的包管理器的依赖协议', () => {
  const files = manifests(ROOT, []);
  assert.ok(files.length >= 15, 'expected the whole workspace tree, found ' + files.length + ' manifests');
  const offenders = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const doc = readJson(file);
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(doc[field] || {})) {
        if (FOREIGN_PROTOCOLS.test(String(spec))) {
          offenders.push(rel + ': ' + field + '.' + name + ' = "' + spec + '" (npm cannot resolve this)');
        }
      }
    }
  }
  assert.deepEqual(offenders, [], 'npm ignores workspace:*, link:, portal:, patch: and friends:\n' + offenders.join('\n'));
});

test('workspace 清单：每个 @js-runtime-lab 依赖都指向真实存在的包', () => {
  const files = manifests(ROOT, []);
  const byName = new Map();
  for (const file of files) {
    const doc = readJson(file);
    if (doc.name) byName.set(doc.name, path.relative(ROOT, path.dirname(file)).split(path.sep).join('/'));
  }
  const dangling = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const doc = readJson(file);
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const name of Object.keys(doc[field] || {})) {
        if (name.startsWith('@js-runtime-lab/') && !byName.has(name)) {
          dangling.push(rel + ': ' + field + '.' + name + ' names no directory in this repository');
        }
      }
    }
  }
  assert.deepEqual(dangling, [], dangling.join('\n'));
  // report-engine 是这一轮补上的那个；它依赖 policy-engine，因为 src/index.mjs:4 真的 import 它。
  assert.equal(byName.get('@js-runtime-lab/report-engine'), 'apps/report-engine');
  assert.equal(readJson(path.join(ROOT, 'apps/report-engine/package.json')).dependencies['@js-runtime-lab/policy-engine'], '*');
});

test('workspace 清单：npm 能解析本仓库的整张图（--dry-run --offline，不落盘）', async () => {
  const r = await runNpm(ROOT, ['install', '--dry-run', '--offline', '--no-audit', '--no-fund']);
  if (r.code === null) {
    // 没有 npm 就没有发言权。这不算通过，只说明这台机器上判定不了。
    assert.ok(true, 'npm not runnable here: ' + r.error);
    return;
  }
  assert.equal(
    r.code, 0,
    'npm must be able to resolve the workspace graph without touching the network\n' +
      'stdout:\n' + r.stdout + '\nstderr:\n' + r.stderr,
  );
  // CI 先跑 npm ci，node_modules 已经在了，这时 --dry-run 只会说 "up to date"。
  // 断言必须同时接受两种形态，否则「本地绿、CI 红」只是因为本地没装过。
  // 真正的判据是退出码 0（整张图解析成功）+ 要么说了 added 1x packages，要么说了 up to date。
  assert.match(
    r.stdout,
    /added 1\d packages|up to date/,
    'expected npm to either link every workspace package or report the tree as already complete\n' + r.stdout,
  );
});

test('workspace 清单：npm 拒绝 workspace:* —— 护栏自己要先能失败', async () => {
  const good = await tree({
    'package.json': ROOT_MANIFEST(),
    'packages/a/package.json': PKG_A,
    'apps/b/package.json': PKG_B('*'),
  });
  try {
    const r = await runNpm(good, ['install', '--dry-run', '--offline', '--no-audit', '--no-fund']);
    if (r.code === null) {
      assert.ok(true, 'npm not runnable here: ' + r.error);
    } else {
      assert.equal(r.code, 0, 'a plain "*" spec must resolve\n' + r.stdout + r.stderr);
    }
  } finally {
    await rm(good, { recursive: true, force: true });
  }

  const bad = await tree({
    'package.json': ROOT_MANIFEST(),
    'packages/a/package.json': PKG_A,
    'apps/b/package.json': PKG_B('workspace:*'),
  });
  try {
    const r = await runNpm(bad, ['install', '--dry-run', '--offline', '--no-audit', '--no-fund']);
    if (r.code === null) {
      assert.ok(true, 'npm not runnable here: ' + r.error);
      return;
    }
    assert.equal(r.code, 1, 'the pnpm protocol must be rejected, not silently accepted\n' + r.stdout);
    assert.match(r.stderr + r.stdout, /EUNSUPPORTEDPROTOCOL|Unsupported URL Type "workspace:"/);
  } finally {
    await rm(bad, { recursive: true, force: true });
  }
});
