#!/usr/bin/env node
// Verify that the repository cannot accidentally publish secrets.
//
// Two directions are checked:
//   1. MUST-IGNORE  — every secret-bearing path must be ignored by .gitignore
//   2. MUST-TRACK   — the templates and sources must stay committable
//
// Uses `git check-ignore` when the directory is a repository, and falls back to
// an internal matcher over .gitignore so the check works before `git init`.
//
// Exit code 0 = safe, 1 = at least one rule is wrong.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GITIGNORE = path.join(ROOT, '.gitignore');

const MUST_IGNORE = [
  '.env',
  '.env.local',
  '.env.production',
  'config/local.json',
  'config/mcp-state.json',
  'node_modules/left-pad/index.js',
  'traces/t1/events.jsonl',
  'reports/report-t1.md',
  'logs/runtime.log',
  'certs/server.pem',
  'certs/server.key',
  'certs/server.p12',
  'certs/server.pfx',
  'certs/client.jks',
  'keys/id_rsa',
  '.ssh/id_rsa',
  '.npmrc',
  'apps/runtime-host/_backup/index.mjs.bak-sandbox-integration-20261110',
  'apps/runtime-host/src/index.mjs.orig',
  'docs/IMPROVEMENT-PLAN-SANDBOX-EXCLUDED.md',
];

const MUST_TRACK = [
  '.env.example',
  '.gitignore',
  'README.md',
  'LICENSE',
  'package.json',
  // lockfile 必须进版本库：它是 CI 上 npm ci 的唯一依据，
  // 也是"这个仓库在某个 commit 上到底装了什么"的唯一记录。
  'package-lock.json',
  'config/default.json',
  'config/local.example.json',
  'config/policy.json',
  'packages/config-loader/src/index.mjs',
  'packages/config-loader/src/dotenv.mjs',
  'scripts/check-gitignore.mjs',
];

function loadRules() {
  const text = readFileSync(GITIGNORE, 'utf8');
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    let pattern = negate ? line.slice(1) : line;
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);
    rules.push({ negate, dirOnly, anchored, pattern });
  }
  return rules;
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') { out += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp('^' + out + '$');
}

/** Match one repo-relative path against the parsed .gitignore rules. */
function isIgnored(relPath, rules) {
  const parts = relPath.split('/');
  let ignored = false;
  for (const rule of rules) {
    const re = globToRegExp(rule.pattern);
    let hit = false;
    if (rule.anchored || rule.pattern.includes('/')) {
      hit = re.test(relPath);
    } else {
      hit = parts.some((seg) => re.test(seg));
    }
    if (!hit && rule.dirOnly) {
      hit = parts.slice(0, -1).some((seg) => re.test(seg))
        || (rule.anchored ? re.test(parts[0]) : parts.slice(0, -1).some((seg) => re.test(seg)));
    }
    if (hit) ignored = !rule.negate;
  }
  return ignored;
}

function gitIgnored(relPaths) {
  try {
    const inside = execFileSync('git', ['-C', ROOT, 'rev-parse', '--is-inside-work-tree'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    if (inside !== 'true') return null;
  } catch {
    return null;
  }
  const result = new Map();
  for (const rel of relPaths) {
    try {
      execFileSync('git', ['-C', ROOT, 'check-ignore', '--no-index', '-q', rel], { stdio: 'ignore' });
      result.set(rel, true);
    } catch {
      result.set(rel, false);
    }
  }
  return result;
}

function main() {
  if (!existsSync(GITIGNORE)) {
    console.error('FAIL .gitignore is missing at ' + GITIGNORE);
    process.exit(1);
  }

  const rules = loadRules();
  const all = [...MUST_IGNORE, ...MUST_TRACK];
  const viaGit = gitIgnored(all);
  const mode = viaGit ? 'git check-ignore' : 'built-in matcher (no repo yet)';
  const ignored = (rel) => (viaGit ? viaGit.get(rel) : isIgnored(rel, rules));

  let failures = 0;
  console.log('gitignore check — ' + mode);
  console.log('');

  console.log('must be ignored:');
  for (const rel of MUST_IGNORE) {
    const ok = ignored(rel) === true;
    if (!ok) failures++;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + rel);
  }

  console.log('');
  console.log('must stay tracked:');
  for (const rel of MUST_TRACK) {
    const ok = ignored(rel) !== true;
    if (!ok) failures++;
    console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + rel);
  }

  console.log('');
  if (failures) {
    console.error(failures + ' rule(s) failed — a secret could be published.');
    process.exit(1);
  }
  console.log('all ' + (MUST_IGNORE.length + MUST_TRACK.length) + ' rules passed.');
}

main();
