import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createApp, clientConfigFor } from '../dist/http.js';
import { Sealer } from '../dist/seal.js';

const SANDBOX = 'https://sandbox.example.test/open-api/v1';
const GOOD_KEY = 'gc_test_goodkey123456';

const remote = {
  publicUrl: new URL('http://localhost'),
  secret: 'x'.repeat(40),
  sandboxUrl: SANDBOX,
  liveUrl: undefined,
  allowLiveWrite: false,
  language: 'vi',
  trustProxy: 0,
};

/** Open API giả: chỉ nhận GOOD_KEY. */
const fakeFetch = async (url, init) => {
  const auth = init.headers.Authorization;
  if (auth !== `ApiKey ${GOOD_KEY}`) {
    return new Response(JSON.stringify({ success: false, error: { code: 'unauthorized', message: 'Invalid API key' } }), { status: 401 });
  }
  if (String(url) === `${SANDBOX}/services`) {
    return new Response(JSON.stringify({ success: true, data: [{ id: 'thue-tai-xe' }] }), { status: 200 });
  }
  return new Response(JSON.stringify({ success: false, error: { code: 'not_found', message: 'nope' } }), { status: 404 });
};

async function start() {
  const app = createApp(remote, fakeFetch);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

const hiddenRequest = (html) => /name="request" value="([^"]+)"/.exec(html)?.[1];

async function authorizeAndGetToken(base, key) {
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(reg.status, 201);
  const client = await reg.json();

  const { verifier, challenge } = pkce();
  const auth = new URL(`${base}/authorize`);
  auth.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st1',
    resource: `${base.replace('127.0.0.1', 'localhost').replace(/:\d+$/, '')}/mcp`,
  }).toString();
  const page = await fetch(auth);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Claude/);
  const request = hiddenRequest(html);
  assert.ok(request);

  const confirm = await fetch(`${base}/authorize/confirm`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request, api_key: key, action: 'allow' }).toString(),
  });
  return { confirm, client, verifier, redirectUri };
}

test('remote: key sai bị từ chối ngay ở trang nhập key', async () => {
  const { server, base } = await start();
  try {
    const { confirm } = await authorizeAndGetToken(base, 'gc_test_wrongkey99999');
    assert.equal(confirm.status, 400);
    assert.match(await confirm.text(), /không đúng hoặc đã bị thu hồi/);
  } finally {
    server.close();
  }
});

test('remote: đủ luồng OAuth rồi gọi công cụ bằng key của người dùng', async () => {
  const { server, base } = await start();
  try {
    const { confirm, client, verifier, redirectUri } = await authorizeAndGetToken(base, GOOD_KEY);
    assert.equal(confirm.status, 302);
    const location = new URL(confirm.headers.get('location'));
    assert.equal(location.origin + location.pathname, redirectUri);
    assert.equal(location.searchParams.get('state'), 'st1');
    const code = location.searchParams.get('code');
    assert.ok(code);
    assert.ok(!code.includes(GOOD_KEY), 'mã uỷ quyền không được lộ key');

    const tokenRes = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: redirectUri }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.ok(tokens.access_token && tokens.refresh_token);
    assert.ok(!tokens.access_token.includes(GOOD_KEY));

    // mã uỷ quyền chỉ dùng được một lần
    const replay = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: redirectUri }).toString(),
    });
    assert.equal(replay.status, 400);

    const mcp = (body, token = tokens.access_token) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const readRpc = async (res) => {
      const text = await res.text();
      const line = text.split('\n').find((l) => l.startsWith('data: '));
      return JSON.parse(line ? line.slice(6) : text);
    };

    const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get('www-authenticate') || '', /resource_metadata/);

    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(init.status, 200);
    assert.match((await readRpc(init)).result.instructions, /sandbox/);

    const list = await readRpc(await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes('create_booking') && names.includes('simulate_booking'));

    const call = await readRpc(await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_services', arguments: {} } }));
    assert.match(call.result.content[0].text, /thue-tai-xe/);

    const refreshed = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    assert.equal(refreshed.status, 200);
  } finally {
    server.close();
  }
});

test('seal: sai loại, bị sửa hoặc hết hạn đều không mở được', () => {
  const s = new Sealer('y'.repeat(40));
  const t = s.seal('access', { key: 'k' }, 60);
  assert.equal(s.open('access', t).key, 'k');
  assert.equal(s.open('refresh', t), null);
  assert.equal(s.open('access', t.slice(0, -2) + (t.endsWith('A') ? 'BB' : 'AA')), null);
  assert.equal(new Sealer('z'.repeat(40)).open('access', t), null);
  assert.equal(s.open('access', s.seal('access', { key: 'k' }, -1)), null);
  assert.throws(() => new Sealer('ngan'), /32 ký tự/);
});

test('clientConfigFor: chọn môi trường theo tiền tố key', () => {
  assert.equal(clientConfigFor(remote, GOOD_KEY).baseUrl, SANDBOX);
  assert.equal(clientConfigFor(remote, 'gc_live_abcdefgh123'), null);
  assert.equal(clientConfigFor(remote, 'abc'), null);
});
