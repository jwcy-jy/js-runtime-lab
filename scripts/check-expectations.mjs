// 静态校验 samples/authorized/expectations.json。
//
// 这个脚本不跑样本，只看声明本身合不合规。它存在的理由：一条声明如果只能被
// 「真跑一次」验证，那它平时就没人看；而声明最容易烂掉的方式不是写错，
// 是被写成一个永远成立的形状（比如只读 status）。这里把那种形状直接判为错误。
//
// 用法：
//   node scripts/check-expectations.mjs            # 只校验声明
//   node scripts/check-expectations.mjs --traces   # 再用已有 trace 复现一次谓词
//
// 退出码：0 全部合规 / 1 有问题 / 2 声明文件不存在

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildView, evaluate, expectationFor, parseExpectations, validateExpectations } from '../apps/trace-analyzer/src/expectations.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TAG = '[expectations]';

const file = path.join(ROOT, 'samples/authorized/expectations.json');
if (!fs.existsSync(file)) {
  console.error(TAG + ' missing ' + path.relative(ROOT, file));
  process.exit(2);
}

let table;
try { table = parseExpectations(fs.readFileSync(file, 'utf8')); } catch (e) {
  console.error(TAG + ' not valid JSON: ' + e.message);
  process.exit(1);
}

const problems = validateExpectations(table);
if (problems.length) {
  console.error(TAG + ' ' + problems.length + ' problem(s):');
  for (const p of problems) console.error(TAG + '   ' + p);
  process.exit(1);
}

const names = Object.keys(table.samples);
// 声明指向一个不存在的样本，是这条清单最常见的腐烂方式：样本改名了，声明还在。
const missing = names.filter((n) => !fs.existsSync(path.join(ROOT, 'samples/authorized', n)));
if (missing.length) {
  console.error(TAG + ' declared sample(s) not on disk: ' + missing.join(', '));
  process.exit(1);
}

console.log(TAG + ' ' + names.length + ' declaration(s) validated: ' + names.join(', '));

if (!process.argv.includes('--traces')) process.exit(0);

// 用已有 trace 复现谓词。取每个样本最新的一份 —— 旧 trace 代表当时的代码，
// 拿它判今天的声明没有意义。
const traceRoot = path.join(ROOT, 'traces');
if (!fs.existsSync(traceRoot)) {
  console.log(TAG + ' no traces/ yet; nothing to replay.');
  process.exit(0);
}
const dirs = fs.readdirSync(traceRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const load = (dir, name) => {
  const p = path.join(traceRoot, dir, name);
  if (!fs.existsSync(p)) return null;
  if (name.endsWith('.jsonl')) {
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
};

let checked = 0;
let unconfirmed = 0;
let skipped = 0;
for (const name of names) {
  // 只认「summary 里写着这个样本名」的 trace。目录名里出现样本名不算证据：
  // demo-<ms> 之前就是这样，靠 includes(stem) 猜中了另一个样本的目录，于是
  // 一份 completed 的 trace 被拿来判一个预期失败的声明，报出「声明过期」——
  // 而那个样本根本没跑过。宁可说「还没录」，也不要猜。
  const wanted = path.basename(name);
  const candidates = dirs
    .filter((d) => fs.existsSync(path.join(traceRoot, d, 'summary.json')))
    .map((d) => ({ dir: d, summary: load(d, 'summary.json') }))
    .filter((c) => c.summary && c.summary.sample === wanted)
    .sort((a, b) => (a.dir < b.dir ? 1 : a.dir > b.dir ? -1 : 0));
  const picked = candidates[0];
  if (!picked) {
    console.log(TAG + ' ' + name + ': no trace recorded yet (run scripts/run-one.mjs -- or older traces predate summary.sample)');
    continue;
  }
  const dir = picked.dir;
  const summaryDoc = picked.summary;
  // 没有沙箱的机器上录的 trace，谓词本来就无从复现：拿它判声明只会得到
  // "没对上的谓词"，那不是声明烂了，是这次没测。跳过并计数，别混进结论。
  if (summaryDoc && summaryDoc.sandbox === 'unavailable') {
    skipped++;
    console.log(TAG + ' ' + name + ': skipped ' + dir + ' (recorded without a sandbox)');
    continue;
  }
  const view = buildView({
    summary: summaryDoc,
    result: load(dir, 'result.json'),
    events: load(dir, 'events.jsonl') || [],
  });
  const verdict = evaluate(expectationFor(table, name), view);
  checked++;
  if (verdict.outcome === 'expected_failure') {
    console.log(TAG + ' ' + name + ': reproduced in ' + dir + ' -- ' + verdict.why);
  } else {
    unconfirmed++;
    console.error(TAG + ' ' + name + ': NOT reproduced in ' + dir + ' (' + verdict.outcome + ')');
    for (const f of verdict.failures) {
      console.error(TAG + '   predicate not met: ' + f.path + ' ' + f.op + ' ' + JSON.stringify(f.expected)
        + ' -- actual ' + JSON.stringify(f.actual) + (f.reason ? ' (' + f.reason + ')' : ''));
    }
  }
}

console.log(TAG + ' replay: ' + checked + ' checked, ' + unconfirmed + ' not reproduced, ' + skipped + ' skipped (no sandbox).');
process.exit(unconfirmed === 0 ? 0 : 1);
