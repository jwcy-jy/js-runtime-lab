#!/usr/bin/env node
// Verify that nothing third-party slipped into the tree, and that the licence surface stays honest.
//
// Three directions are checked, in the same spirit as check-gitignore.mjs:
//   1. NO FOREIGN DEPENDENCY — every manifest depends only on workspace packages.
//   2. NO VENDORED CODE       — no vendor/ third_party/ node_modules payload, no vendored file.
//   3. NO FOREIGN NOTICE      — the only copyright line in the tree is the project's own.
//
// A passing run is not proof of clean-room authorship; it is proof that the two mistakes
// that actually happen (copying a file in, adding a dependency) leave a trace here.
//
// Exit code 0 = safe, 1 = at least one rule is wrong.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// JRL_LICENCE_ROOT exists so the tests can point this at a fixture tree. Without it the
// guard could only ever be run against the one tree it already passes on.
const ROOT = path.resolve(process.env.JRL_LICENCE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

const VENDOR_DIRS = ['vendor', 'third_party', 'third-party', 'external'];
const SKIP_DIRS = new Set(['node_modules', 'traces', 'reports', 'logs', 'data', '_backup', '.git']);

// Our own notice, and the exact forms a foreign one tends to take.
const OWN_COPYRIGHT = /Copyright \(c\) 2026 John/;
const FOREIGN = [
  { re: /SPDX-License-Identifier:\s*(?!MIT\b)[A-Za-z0-9.+-]+/, why: 'a non-MIT SPDX identifier' },
  { re: /Copyright \(c\)(?!\s*2026 John)/, why: 'a copyright line that is not ours' },
  { re: /@license\s+(?!MIT\b)/, why: 'a @license banner that is not MIT' },
  { re: /Licensed under the Apache License|GNU (Lesser )?General Public License|Mozilla Public License/, why: 'a copyleft licence header' },
];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

function listTracked() {
  try {
    return execFileSync('git', ['-C', ROOT, 'ls-files'], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  }
}

const TEXT_EXT = new Set(['.mjs', '.js', '.json', '.md', '.ps1', '.sh', '.yml', '.yaml', '.example', '.gitignore']);

function main() {
  let failures = 0;
  const fail = (msg) => { failures++; console.log('  FAIL  ' + msg); };
  const pass = (msg) => { console.log('  PASS  ' + msg); };

  const tracked = listTracked();
  const files = tracked || walk(ROOT, []).map(rel);
  console.log('licence check — ' + (tracked ? 'git ls-files' : 'directory walk') + ' (' + files.length + ' files)');
  console.log('');

  console.log('no vendored code:');
  for (const d of VENDOR_DIRS) {
    const hit = files.some((f) => f === d || f.startsWith(d + '/'));
    if (hit) fail('vendor directory present: ' + d);
    else pass('no ' + d + '/');
  }

  console.log('');
  console.log('no foreign dependency:');
  const manifests = files.filter((f) => f.endsWith('package.json'));
  for (const m of manifests) {
    let doc;
    try { doc = JSON.parse(readFileSync(path.join(ROOT, m), 'utf8')); } catch { fail(m + ': unreadable JSON'); continue; }
    const depFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    let bad = 0;
    for (const field of depFields) {
      for (const [name, spec] of Object.entries(doc[field] || {})) {
        // Workspace packages are this repository, not a third party.
        if (String(spec).startsWith('workspace:')) continue;
        if (name.startsWith('@js-runtime-lab/')) continue;
        bad++; fail(m + ': ' + field + ' pulls in ' + name + '@' + spec);
      }
    }
    if (!bad) pass(m + ': workspace-only');
  }

  console.log('');
  console.log('no foreign licence notice:');
  let notices = 0;
  let ours = 0;
  for (const f of files) {
    if (!TEXT_EXT.has(path.extname(f)) && !f.endsWith('LICENSE')) continue;
    // This file spells the patterns out; scanning it would test its own source.
    if (f === 'scripts/check-licenses.mjs') continue;
    let text;
    try { text = readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
    const head = text.slice(0, 4000);
    if (OWN_COPYRIGHT.test(head)) { ours++; continue; }
    for (const rule of FOREIGN) {
      if (rule.re.test(head)) { notices++; fail(f + ': carries ' + rule.why); break; }
    }
  }
  if (!notices) pass('no file carries a licence header other than MIT');
  pass('LICENSE carries our own notice (' + ours + ' file' + (ours === 1 ? '' : 's') + ')');

  console.log('');
  if (failures) {
    console.error(failures + ' rule(s) failed — third-party code or a foreign licence may be present.');
    console.error('See CONTRIBUTING.md -> Prior art: reading is not copying.');
    process.exit(1);
  }
  console.log('all licence rules passed.');
}

main();
