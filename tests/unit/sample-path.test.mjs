// samples/ 边界：越界拒绝、内部通过、符号链接不骗人。
//
// 这些断言防的是同一件事的两种表现：把仓库里的其它文件当样本跑，以及
// summary.sample 里只剩 basename 时无法自证来源。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSample } from '../../scripts/lib/sample-path.mjs';

function withTree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jrl-sample-'));
  fs.mkdirSync(path.join(root, 'samples', 'authorized'), { recursive: true });
  fs.writeFileSync(path.join(root, 'samples', 'authorized', 'ok.mjs'), '// ok\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{}\n');
  fs.mkdirSync(path.join(root, 'apps'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'x.mjs'), '// x\n');
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('samples/ 内的相对路径通过，返回绝对真实路径', () => withTree((root) => {
  const got = resolveSample(root, 'samples/authorized/ok.mjs');
  assert.equal(got, fs.realpathSync.native(path.join(root, 'samples', 'authorized', 'ok.mjs')));
}));

test('向上越界被拒绝，错误码是 SAMPLE_OUTSIDE', () => withTree((root) => {
  assert.throws(() => resolveSample(root, '../outside.mjs'), (e) => {
    assert.equal(e.code, 'SAMPLE_OUTSIDE');
    assert.match(e.message, /sample must live under samples\//);
    return true;
  });
}));

test('仓库内但不在 samples/ 下的文件被拒绝', () => withTree((root) => {
  assert.throws(() => resolveSample(root, 'package.json'), /sample must live under samples\//);
  assert.throws(() => resolveSample(root, 'apps/x.mjs'), /sample must live under samples\//);
}));

test('samples 前缀相同但不同目录的兄弟路径被拒绝', () => withTree((root) => {
  fs.mkdirSync(path.join(root, 'samples-other'), { recursive: true });
  fs.writeFileSync(path.join(root, 'samples-other', 'x.mjs'), '// x\n');
  assert.throws(() => resolveSample(root, 'samples-other/x.mjs'), /sample must live under samples\//);
}));

test('指向仓外的符号链接按 realpath 拒绝，而不是按字符串前缀放过', () => withTree((root) => {
  const link = path.join(root, 'samples', 'authorized', 'link.mjs');
  const target = path.join(root, 'apps', 'x.mjs');
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'file' : undefined);
  } catch (e) {
    // Windows 非管理员默认无符号链接权限。跳过而不是假装通过 —— 这条在 Linux CI 上会真跑。
    assert.ok(/EPERM|EACCES/.test(String(e.code)), 'unexpected symlink error: ' + e.message);
    return;
  }
  assert.throws(() => resolveSample(root, 'samples/authorized/link.mjs'), /sample must live under samples\//);
}));

test('不存在的样本报 not found，与越界区分开', () => withTree((root) => {
  assert.throws(() => resolveSample(root, 'samples/authorized/missing.mjs'), (e) => {
    assert.equal(e.code, 'SAMPLE_MISSING');
    assert.match(e.message, /sample not found: /);
    return true;
  });
}));

test('mustExist:false 时只查边界，不查存在性', () => withTree((root) => {
  const got = resolveSample(root, 'samples/authorized/not-yet.mjs', { mustExist: false });
  // 比较 canonical 形态：os.tmpdir() 在 Windows 上可能给 8.3 短名，函数返回的是长名。
  const want = path.join(fs.realpathSync.native(root), 'samples', 'authorized', 'not-yet.mjs');
  assert.equal(got.toLowerCase(), want.toLowerCase());
}));

test('samples 目录本身算边界内（不是文件，但边界判定不该在这里代替调用方报错）', () => withTree((root) => {
  const got = resolveSample(root, 'samples', { mustExist: false });
  assert.equal(got, fs.realpathSync.native(path.join(root, 'samples')));
}));
