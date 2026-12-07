// 全量语法门禁：仓库里每个 .mjs/.cjs 都必须能被 node --check 解析。
//
// 为什么不用 eslint：这个仓库运行时依赖是空的，为了 lint 引入一棵依赖树，
// 和 `## Scope and intended use` 里写的「研究工具，依赖越少越好」冲突。
// node --check 覆盖的是最容易在重构里踩到的那类错误（括号、残留语句、非法 export），
// 零依赖、零配置、和运行时的解析器完全一致。
//
// 它不检查未使用变量、不检查风格。那两件事在评审里做，不在这里假装做了。

import { execFileSync } from 'node:child_process';

// 已跟踪 + 未跟踪但没被忽略。只查已跟踪的话，新写的文件要等到 commit 之后才被检查 ——
// 而 pre-push 跑的正是这个脚本，等于"最后一关放过了最新的一份代码"。
function gitLsFiles() {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.mjs', '*.cjs'], { encoding: 'utf8' });
  return [...new Set(out.split('\n').map((s) => s.trim()).filter(Boolean))].sort();
}

const files = gitLsFiles();
const failures = [];

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    const detail = String(e.stderr || e.stdout || e.message || '').trim();
    failures.push({ file, detail: detail.split('\n').slice(0, 6).join('\n') });
  }
}

if (failures.length) {
  for (const f of failures) {
    console.error('syntax: ' + f.file);
    console.error(f.detail.replace(/^/gm, '  '));
  }
  console.error(failures.length + ' of ' + files.length + ' file(s) failed to parse.');
  process.exit(1);
}

console.log('all ' + files.length + ' files parse.');
