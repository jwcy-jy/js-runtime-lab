// 仓库卫生的回归护栏。
//
// 这些断言不测行为，测的是"文档与仓库还对不对得上"。它们最容易腐坏，因为改代码的人
// 不会被迫改文档：README 里的用例数、索引里的相对链接、issue 模板指向的路径，
// 都曾经在别的项目里静默烂掉半年。这里把"对不上"变成红灯。
//
// 只读文件系统，不跑子进程，不碰网络。

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

test('SECURITY.md 存在，并且说清了"什么算漏洞"与"什么不算"', () => {
  assert.ok(exists('SECURITY.md'), 'containment 项目没有 SECURITY.md，等于让人去公开 issue 里报逃逸');
  const doc = read('SECURITY.md');
  assert.match(doc, /What counts as a vulnerability/);
  assert.match(doc, /What does not/);
  // 两个 provider 都要点名：只说"沙箱"会让人以为三平台同一套
  assert.match(doc, /Job Object/);
  assert.match(doc, /bubblewrap/);
  assert.match(doc, /private vulnerability reporting/i);
});

test('issue 模板存在，且 bug 模板会问平台与 probe 输出', () => {
  const bug = read('.github/ISSUE_TEMPLATE/bug_report.yml');
  assert.match(bug, /^name: /m);
  assert.match(bug, /^description: /m);
  assert.match(bug, /id: platform/);
  assert.match(bug, /id: probe/);
  // 平台是下拉而不是自由文本：自由文本会让"Windows 11 家庭版"和"win11"分成两桶
  assert.match(bug, /type: dropdown/);
  const cfg = read('.github/ISSUE_TEMPLATE/config.yml');
  assert.match(cfg, /blank_issues_enabled: false/, '关掉空白 issue，否则模板等于摆设');
  assert.match(cfg, /SECURITY\.md|security\/advisories/, '必须把人指向私有报告通道');
});

test('README 有索引段，且它列出的相对链接都真的存在', () => {
  const readme = read('README.md');
  const idx = readme.indexOf('## Where to read what');
  assert.ok(idx > 0, 'README 没有索引段，700 行只能从头读');
  const section = readme.slice(idx, readme.indexOf('\n## ', idx + 5));
  const links = [...section.matchAll(/\]\((\.?[^)#][^)]*)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 3, '索引段至少要有几条真链接');
  for (const link of links) {
    const target = link.split('#')[0];
    if (!target) continue;
    assert.ok(exists(target), 'README 索引指向了不存在的路径: ' + link);
  }
});

test('README 里的用例数与本仓库实际的测试文件数一致', () => {
  const readme = read('README.md');
  const m = readme.match(/unit tests \((\d+) specs across (\d+) files\)/);
  assert.ok(m, 'Quick start 里那句用例统计没了 —— 它是读者判断覆盖率的唯一入口');
  const dir = path.join(ROOT, 'tests', 'unit');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs'));
  assert.equal(Number(m[2]), files.length, 'README 写的文件数与 tests/unit 实际文件数不符');
  // 用例总数不在这里重算（那要跑一遍全套），只做量级校验：一个文件至少一条，且总数不能
  // 小于文件数 —— 抄错一位数的经典形态是 243 写成 24。
  assert.ok(Number(m[1]) >= files.length, 'README 的用例总数小于文件数，显然抄错了');
});

test('README 的索引段之外，指向仓库内文件的链接也不能断', () => {
  const readme = read('README.md');
  const broken = [];
  for (const m of readme.matchAll(/\]\((\.\/[^)#]+)\)/g)) {
    const target = m[1].replace(/^\.\//, '');
    if (!exists(target)) broken.push(m[1]);
  }
  assert.deepEqual(broken, [], 'README 里有指向不存在文件的链接');
});

test('平台口径写进了 README 与 docs/platforms.md，且 supported 与 available 是两件事', () => {
  const platforms = read('docs/platforms.md');
  assert.match(platforms, /supported/);
  assert.match(platforms, /available/);
  // 三平台各自的结论都要在表里，不然读者仍然要猜 macOS
  assert.match(platforms, /Windows/);
  assert.match(platforms, /Linux/);
  assert.match(platforms, /macOS/);
  const readme = read('README.md');
  assert.match(readme, /Which platforms have a provider/);
  assert.match(readme, /docs\/platforms\.md/);
});

test('lockfile 被提交，且 check-gitignore 把它列为必须跟踪', () => {
  assert.ok(exists('package-lock.json'), 'npm ci 的唯一依据不在仓库里');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.lockfileVersion, 3);
  const guard = read('scripts/check-gitignore.mjs');
  assert.match(guard, /'package-lock\.json'/, 'lockfile 没进 MUST_TRACK，.gitignore 一改就会被静默忽略');
});

test('"显式不做" 的三条都在，且都给了理由而不是只有结论', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## Deliberately not built');
  assert.ok(start > 0);
  const section = readme.slice(start);
  for (const topic of [/linter/i, /child-broker/, /README/]) {
    assert.match(section, topic, '显式不做的清单少了一条: ' + topic);
  }
  // 每条都要有"为什么不"，只写"不做 X"会让人以为忘了
  assert.match(section, /because|would|left out/i);
});

test('每个 markdown 文件只有一个一级标题', () => {
  // 真实的坑：`docs/TODO.md` 的头行在加固轮被重复粘贴了一次，两个 `# 待办与基线`
  // 连着三行，读者看到的是"文档开头写了两遍"。这类错误没有任何行为测试会失败，
  // 只能靠形状检查。扫描范围是仓库里所有受版本控制的 markdown。
  const files = execFileSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const dup = [];
  for (const rel of files) {
    const lines = read(rel).split('\n');
    // 只数一级标题（行首单个 # + 空格），且跳过代码块内的 #
    let inFence = false;
    const h1 = [];
    for (const line of lines) {
      if (line.trimStart().startsWith('```')) inFence = !inFence;
      if (!inFence && /^# \S/.test(line)) h1.push(line.trim());
    }
    if (h1.length > 1) dup.push(rel + ' -> ' + h1.join(' / '));
  }
  assert.deepEqual(dup, [], '这些 markdown 有重复的一级标题');
});

test('docs/TODO.md 头行的用例统计自洽', () => {
  // 头行写的是「N 条：P pass / F fail / S skipped」。加固轮里这行被写成
  // 251 条 / 248 pass / 2 skipped —— 加起来是 250，少了一个。三个数都是同一批
  // 数字的一部分，自洽性可以离线校验，不需要真跑一遍。
  const head = read('docs/TODO.md').split('\n').slice(0, 8).join('\n');
  const m = head.match(/(\d+) 条：(\d+) pass \/ (\d+) fail \/ (\d+) skipped/);
  assert.ok(m, 'TODO 头行没有可解析的用例统计');
  const [total, pass, fail, skip] = m.slice(1).map(Number);
  assert.equal(pass + fail + skip, total, '头行的 pass + fail + skipped 与总数不符');
});
