import { test } from 'node:test';
import assert from 'node:assert';
import { redact } from '../../packages/trace-schema/src/index.mjs';

test('redact: 正则元字符不抛，按字面量匹配', () => {
  // 旧实现把 key 直接拼进 RegExp，'a(b' 会抛 Unterminated group。
  assert.doesNotThrow(() => redact('a(b=x', ['a(b']));
  assert.equal(redact('a(b=secret-value', ['a(b']), 'a(b=[REDACTED]');
  // 反向断言：'a(b' 不能退化成匹配字面串 'a(b' 的松散前缀，未命中就不动。
  assert.equal(redact('axb=secret-value', ['a(b']), 'axb=secret-value');
});

test('redact: 只打码 key 后面的值，不吞整串', () => {
  const out = redact('token=hunter2; user=bob', ['token']);
  assert.equal(out, 'token=[REDACTED]; user=bob');
  // key 名必须还在，否则脱敏后的 trace 无法核对打了几个值。
  assert.ok(out.includes('user=bob'));
});

test('redact: 空 key 表原样返回（旧实现正则为 () 恒真，全变 [REDACTED]）', () => {
  const s = 'anything at all';
  assert.equal(redact(s, []), s);
  assert.equal(redact(s, undefined), s);
  assert.equal(redact(s, [null, '  ']), s);
});

test('redact: 冒号写法与引号写法都只打码值', () => {
  assert.equal(redact('password: "p@ss word"', ['password']), 'password: [REDACTED]');
  assert.equal(redact('api_key=abc123', ['api_key']), 'api_key=[REDACTED]');
});

test('redact: 未命中时原样返回', () => {
  assert.equal(redact('nothing here', ['token']), 'nothing here');
});
