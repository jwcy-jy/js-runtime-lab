// 许可审查的回归护栏。
//
// 这条测试存在的理由和 check-gitignore 那条一样：护栏本身要能失败。
// 一个只会 PASS 的检查脚本，等于给自己发了一张"我审过了"的证明。
// 因此这里不用仓库本身当输入 —— 它本来就该通过 —— 而是造三棵小树：
// 一棵干净的、一棵塞了 vendor 的、一棵带 Apache 头的、一棵依赖外部的。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/check-licenses.mjs');

function runGuard(root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: Object.assign({}, process.env, { JRL_LICENCE_ROOT: root }),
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
  const dir = await mkdtemp(path.join(tmpdir(), 'jrl-licence-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }
  return dir;
}

const CLEAN = {
  'package.json': JSON.stringify({ name: 'x', license: 'MIT', dependencies: {} }, null, 2),
  'src/index.mjs': 'export const a = 1;\n',
};

test('许可审查：干净的小树通过', async () => {
  const dir = await tree(CLEAN);
  try {
    const r = await runGuard(dir);
    assert.equal(r.code, 0, 'expected exit 0\nstdout:\n' + r.stdout + '\nstderr:\n' + r.stderr);
    assert.match(r.stdout, /all licence rules passed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('许可审查：出现 vendor/ 就失败，并指名目录', async () => {
  const dir = await tree(Object.assign({}, CLEAN, { 'vendor/lib.js': 'module.exports = 1;\n' }));
  try {
    const r = await runGuard(dir);
    assert.equal(r.code, 1, 'a vendored payload must fail the build');
    assert.match(r.stdout, /FAIL {2}vendor directory present: vendor/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('许可审查：manifest 依赖外部包就失败，而 workspace: 依赖不算外部', async () => {
  const withExternal = {
    'package.json': JSON.stringify({ name: 'x', dependencies: { 'left-pad': '^1.0.0' } }, null, 2),
  };
  const dir = await tree(withExternal);
  try {
    const r = await runGuard(dir);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /pulls in left-pad/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const workspaceOnly = {
    'package.json': JSON.stringify({ name: 'x', dependencies: { '@js-runtime-lab/env-core': 'workspace:*' } }, null, 2),
  };
  const dir2 = await tree(workspaceOnly);
  try {
    const r = await runGuard(dir2);
    assert.equal(r.code, 0, 'workspace links are this repository, not a third party\n' + r.stdout);
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

test('许可审查：非 MIT 的许可头就失败（Apache 与 GPL 各一条）', async () => {
  // 这些头必须拼出来，不能写成字面量：本文件自己在被扫描的树里，
  // 一个真实的 SPDX 头会让护栏在这条测试上先失败一次。
  const SPDX = ['// SPDX', '-License-Identifier: ', 'Apache', '-2.0\n'].join('');
  const GPL = ['/*\n * Licensed under the GNU ', 'General Public License v3.\n */\n'].join('');
  const COPY = ['// Copyright ', '(c) 2019 Someone ', 'Else\n'].join('');
  for (const header of [SPDX, GPL, COPY]) {
    const dir = await tree(Object.assign({}, CLEAN, { 'src/vendored.mjs': header + 'export default 1;\n' }));
    try {
      const r = await runGuard(dir);
      assert.equal(r.code, 1, 'header should have been rejected: ' + header.trim());
      assert.match(r.stdout, /src\/vendored\.mjs: carries/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
