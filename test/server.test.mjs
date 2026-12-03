import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, GoCheapClient, ApiError } from '../dist/client.js';
import { idempotencyKeyFor } from '../dist/tools.js';

const base = { GOCHEAP_API_URL: 'https://api.example.test/open-api/v1/', GOCHEAP_API_KEY: 'gc_test_abc' };

test('loadConfig: nhận key sandbox, bỏ dấu / cuối base URL', () => {
  const c = loadConfig(base);
  assert.equal(c.mode, 'test');
  assert.equal(c.baseUrl, 'https://api.example.test/open-api/v1');
  assert.equal(c.allowLiveWrite, false);
});

test('loadConfig: từ chối thiếu biến, key sai tiền tố, URL không phải https', () => {
  assert.throws(() => loadConfig({ GOCHEAP_API_KEY: 'gc_test_abc' }), /GOCHEAP_API_URL/);
  assert.throws(() => loadConfig({ ...base, GOCHEAP_API_KEY: 'abc' }), /gc_test_/);
  assert.throws(() => loadConfig({ ...base, GOCHEAP_API_URL: 'http://api.example.test' }), /https/);
});

test('key live: chặn ghi trừ khi bật GOCHEAP_ALLOW_LIVE_WRITE', () => {
  const live = loadConfig({ ...base, GOCHEAP_API_KEY: 'gc_live_abc' });
  assert.equal(new GoCheapClient(live).canWrite, false);
  const allowed = loadConfig({ ...base, GOCHEAP_API_KEY: 'gc_live_abc', GOCHEAP_ALLOW_LIVE_WRITE: 'true' });
  assert.equal(new GoCheapClient(allowed).canWrite, true);
});

test('Idempotency-Key cố định theo quote, dài 64 ký tự', () => {
  assert.equal(idempotencyKeyFor('qt_1'), idempotencyKeyFor('qt_1'));
  assert.notEqual(idempotencyKeyFor('qt_1'), idempotencyKeyFor('qt_2'));
  assert.equal(idempotencyKeyFor('qt_1').length, 64);
});

test('client: gửi header đúng, đọc lỗi GOCheap thành ApiError', async () => {
  let seen;
  const fakeFetch = async (url, init) => {
    seen = { url: String(url), init };
    return new Response(JSON.stringify({ success: false, error: { code: 'rate_limited', message: 'Too many requests' } }), {
      status: 429,
      headers: { 'retry-after': '12' },
    });
  };
  const client = new GoCheapClient(loadConfig(base), fakeFetch);
  await assert.rejects(client.request('GET', '/bookings', { query: { status: 'completed', page: undefined } }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.code, 'rate_limited');
    assert.match(e.message, /12 giây/);
    return true;
  });
  assert.equal(seen.url, 'https://api.example.test/open-api/v1/bookings?status=completed');
  assert.equal(seen.init.headers.Authorization, 'ApiKey gc_test_abc');
});
