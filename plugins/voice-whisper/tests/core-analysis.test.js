import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../core/index.js';

test('redactSecrets strips private keys, API tokens, JWTs, bearer headers, secret assignments, and credential URLs', () => {
  const raw = [
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----',
    'token=sk-1234567890abcdef',
    'ghp_1234567890abcdefghij',
    'Authorization: Bearer super-secret-jwt-value',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456',
    'api_key="my-secret-value"',
    'https://alice:hunter2@example.com/path'
  ].join('\n');
  const result = redactSecrets(raw);
  assert.ok(result.includes('[REDACTED PRIVATE KEY]'));
  assert.ok(!result.includes('abc123'));
  assert.ok(!result.includes('sk-1234567890abcdef'));
  assert.ok(!result.includes('ghp_1234567890abcdefghij'));
  assert.ok(!result.includes('super-secret-jwt-value'));
  assert.ok(!result.includes('signature123456'));
  assert.ok(!result.includes('my-secret-value'));
  assert.ok(!result.includes('hunter2'));
  assert.ok(result.includes('https://[REDACTED]@example.com/path'));
  assert.equal(redactSecrets('Обычный текст про DeepSeek Harness'), 'Обычный текст про DeepSeek Harness');
});
