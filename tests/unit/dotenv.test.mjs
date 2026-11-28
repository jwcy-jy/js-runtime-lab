// Unit spec for the dependency-free .env reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDotEnv, loadDotEnv, maskSecret, requireEnv } from '../../packages/config-loader/src/dotenv.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '../fixtures/dotenv/sample.env');

test('parseDotEnv handles quotes, export prefix and comments', () => {
  const vars = parseDotEnv([
    '# comment',
    'PLAIN=1',
    'export EXPORTED=2',
    'DOUBLE="a b"',
    "SINGLE='a b'",
    'TRAILING=abc # note',
    'EMPTY=',
    'not a valid line',
    '1BAD=x',
  ].join('\n'));

  assert.equal(vars.PLAIN, '1');
  assert.equal(vars.EXPORTED, '2');
  assert.equal(vars.DOUBLE, 'a b');
  assert.equal(vars.SINGLE, 'a b');
  assert.equal(vars.TRAILING, 'abc');
  assert.equal(vars.EMPTY, '');
  assert.equal(vars['1BAD'], undefined);
});

test('loadDotEnv keeps existing environment unless override is set', () => {
  const key = 'REA_GATEWAY_TOKEN';  // present in the fixture
  process.env[key] = 'from-shell';
  try {
    const kept = loadDotEnv(FIXTURE);
    assert.equal(kept.found, true);
    assert.equal(process.env[key], 'from-shell');
    assert.ok(kept.kept >= 1);
    assert.ok(kept.keys.includes('JS_RUNTIME_NODE'));

    loadDotEnv(FIXTURE, { override: true });
    assert.equal(process.env.JS_RUNTIME_NODE, 'C:/fake/node.exe');
  } finally {
    delete process.env[key];
  }
});

test('missing .env file is reported, not thrown', () => {
  const r = loadDotEnv(path.join(HERE, 'no-such-file.env'));
  assert.equal(r.found, false);
  assert.equal(r.applied, 0);
});

test('maskSecret never reveals a full value', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('short'), '***');
  assert.equal(maskSecret('0123456789abcdef'), '***cdef');
});

test('requireEnv names the missing key', () => {
  delete process.env.JRL_ABSENT_KEY;
  assert.throws(() => requireEnv('JRL_ABSENT_KEY', 'see .env.example'), /JRL_ABSENT_KEY/);
  process.env.JRL_ABSENT_KEY = 'ok';
  assert.equal(requireEnv('JRL_ABSENT_KEY'), 'ok');
  delete process.env.JRL_ABSENT_KEY;
});
