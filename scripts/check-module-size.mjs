// 模块体积门禁：单个 .mjs 超过阈值就红。
//
// 阈值不是审美标准，是「还能被一次读完」的上限。分两档，因为测试文件天然更长：
//   src   28000 B —— 当前最大 packages/net-observer/src/index.mjs 26281 B，留 6% 余量
//   test  32000 B —— 当前最大 tests/unit/child-broker.test.mjs 28132 B，留 13% 余量
//
// 留得紧是故意的：谁再往里堆一千多字节就会先撞到这条，而不是等它长到 40KB
// 才在评审里吵。超限时的两条出路写在报错里：先拆，或者先在头注释里说清为什么不能拆。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const LIMITS = [
  { name: 'test', pattern: /^tests\//, bytes: 32000 },
  { name: 'src', pattern: /.*/, bytes: 28000 },
];

function limitFor(file) {
  return LIMITS.find((l) => l.pattern.test(file));
}

// 与 check-syntax.mjs 同一口径：已跟踪 + 未跟踪但没被忽略，否则刚写的大文件要等 commit 才现形。
const files = [...new Set(
  execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.mjs'], { encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean),
)].sort();

const over = [];
let largest = { file: null, bytes: 0, limit: 0 };

for (const file of files) {
  const bytes = fs.statSync(file).size;
  const limit = limitFor(file);
  if (bytes > largest.bytes) largest = { file, bytes, limit: limit.bytes };
  if (bytes > limit.bytes) over.push({ file, bytes, limit: limit.bytes, name: limit.name });
}

if (over.length) {
  for (const o of over) {
    console.error('module too large: ' + o.file + ' is ' + o.bytes + ' B (' + o.name + ' limit ' + o.limit + ' B)');
    console.error('  split it, or add a header comment explaining why it cannot be split, then raise the limit in this script.');
  }
  console.error(over.length + ' module(s) over the limit.');
  process.exit(1);
}

console.log('largest module: ' + largest.file + ' (' + largest.bytes + ' B, ' + largest.limit + ' B limit)');
