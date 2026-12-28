// Real bundled Worker exercised in workerd with an in-memory KV and synthetic
// owner secret. No connection to QQ, no external network or real credentials.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const origin = 'https://qq-mail-mcp.example.test';
const secret = randomBytes(32).toString('hex');
const state = randomBytes(16).toString('hex');
const redirect = 'https://chatgpt.com/connector/oauth/synthetic-test';
const verifier = randomBytes(48).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

const baseBindings = {
  PUBLIC_ORIGIN: origin,
  OWNER_LOGIN_SECRET: secret,
  AUTH_EPOCH: '1',
  ALLOWED_REDIRECT_ORIGINS: 'https://chatgpt.com',
  ALLOWED_MCP_ORIGINS: 'https://chatgpt.com',
  ALLOW_LOOPBACK_REDIRECTS: 'false'
};

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler-build/index.js',
  compatibilityDate: '2026-12-20',
  compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
  kvNamespaces: ['OAUTH_KV'],
  bindings: baseBindings
}));

const fetch = (path, init = {}) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...init });
const postJSON = (path, body, hdrs = {}) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...hdrs }, body: JSON.stringify(body) });
const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
let count = 0;
const ok = (label) => { count++; console.log('PASS ' + label); };

let savedToken;
let savedClientId;
let kvSnapshot = [];

try {
  const kv = await mf.getKVNamespace('OAUTH_KV');

  const health = await fetch('/health');
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.mode, 'read-only');
  assert.equal(healthJson.version, '0.3.0');
  ok('health without secrets (v0.3.0)');

  const noauth = await postJSON('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers);
  assert.equal(noauth.status, 401);
  ok('unauthenticated MCP blocked');

  const discovery = await fetch('/.well-known/oauth-authorization-server');
  assert.equal(discovery.status, 200);
  const metadata = await discovery.json();
  assert.equal(metadata.issuer, origin);
  assert.ok(metadata.scopes_supported.includes('mail:read'));
  ok('OAuth discovery advertises read-only scope');

  const prm = await fetch('/.well-known/oauth-protected-resource/mcp');
  assert.equal(prm.status, 200);
  const prmJson = await prm.json();
  assert.equal(prmJson.resource, origin + '/mcp');
  assert.ok(prmJson.authorization_servers.includes(origin));
  assert.ok(prmJson.scopes_supported.includes('mail:read'));
  ok('OAuth protected resource metadata published');

  // Disallowed redirect URI and oversized client_name must be rejected BEFORE any KV write.
  const keysBeforeBadReg = (await kv.list()).keys.length;
  const badReg = await postJSON('/oauth/register', {
    client_name: 'Evil Client',
    redirect_uris: ['https://evil.example.test/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code']
  });
  assert.equal(badReg.status, 400);
  assert.equal((await badReg.json()).error, 'invalid_client_metadata');
  assert.equal((await kv.list()).keys.length, keysBeforeBadReg, 'disallowed redirect_uri must not write KV');

  const longNameReg = await postJSON('/oauth/register', {
    client_name: 'A'.repeat(121),
    redirect_uris: [redirect],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code']
  });
  assert.equal(longNameReg.status, 400);
  assert.equal((await kv.list()).keys.length, keysBeforeBadReg, 'oversized client_name must not write KV');
  ok('DCR rejects disallowed redirect_uri and oversized client_name before KV write');

  const register = async (callback, clientName = 'Synthetic ChatGPT test') => {
    const resp = await postJSON('/oauth/register', {
      client_name: clientName,
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code']
    });
    assert.equal(resp.status, 201, await resp.clone().text());
    return (await resp.json()).client_id;
  };
  const clientId = await register(redirect);
  savedClientId = clientId;
  ok('dynamic public-client registration');

  function authURL(clientID, callback = redirect, scope = 'mail:read') {
    return '/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: clientID, redirect_uri: callback,
      scope, state, code_challenge: challenge, code_challenge_method: 'S256', resource: origin + '/mcp'
    });
  }

  const broad = await fetch(authURL(clientId, redirect, 'mail:read mail:send'));
  assert.ok(broad.status >= 400);
  ok('extra scope rejected');

  const startConsent = async () => {
    const resp = await fetch(authURL(clientId));
    assert.equal(resp.status, 200, await resp.clone().text());
    assert.equal(resp.headers.get('referrer-policy'), 'same-origin');
    assert.match(resp.headers.get('content-security-policy') || '', /form-action 'self' https:\/\/chatgpt\.com/);
    const cookie = resp.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
    const html = await resp.text();
    const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
    assert.ok(handle && cookie);
    return { handle, cookie };
  };

  const submitConsent = (handle, cookie, { decision = 'approve', ownerSecret = secret, originHeader = origin } = {}) =>
    fetch('/authorize', {
      method: 'POST',
      headers: { Origin: originHeader, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, decision, owner_secret: ownerSecret })
    });

  // Invalid handle with right vs wrong secret must return identical 400 (no oracle).
  const oracleRight = await submitConsent('invalid-handle-xyz', '', { ownerSecret: secret });
  const oracleWrong = await submitConsent('invalid-handle-xyz', '', { ownerSecret: 'wrong-secret' });
  assert.equal(oracleRight.status, 400);
  assert.equal(oracleWrong.status, 400);
  assert.equal(await oracleRight.text(), await oracleWrong.text());
  ok('no POST /authorize handle-less secret-guessing oracle');

  // Cross-origin POST rejected.
  const first = await startConsent();
  assert.equal((await submitConsent(first.handle, first.cookie, { originHeader: 'https://attacker.example.test' })).status, 403);
  ok('cross-origin consent rejected');

  // Wrong owner_secret on valid handle returns 403, clears cookie, sets NO_STORE, and CONSUMES the handle.
  const wrongResp = await submitConsent(first.handle, first.cookie, { ownerSecret: 'wrong-secret' });
  assert.equal(wrongResp.status, 403);
  assert.equal(wrongResp.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(wrongResp.headers.get('cache-control'), 'no-store');
  assert.equal(wrongResp.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(wrongResp.headers.getSetCookie().some(c => c.includes('Max-Age=0')), 'failed consent must clear consent cookie');
  const retrySameHandle = await submitConsent(first.handle, first.cookie, { ownerSecret: secret });
  assert.equal(retrySameHandle.status, 400, 'handle must be consumed after wrong secret');
  ok('wrong owner secret consumes consent handle and clears cookie');

  // decision=deny returns 302 with access_denied and Referrer-Policy: no-referrer.
  const denyTx = await startConsent();
  const deniedResp = await submitConsent(denyTx.handle, denyTx.cookie, { decision: 'deny', ownerSecret: '' });
  assert.equal(deniedResp.status, 302);
  assert.equal(deniedResp.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(deniedResp.headers.get('x-content-type-options'), 'nosniff');
  const deniedLoc = new URL(deniedResp.headers.get('location'));
  assert.equal(deniedLoc.origin, 'https://chatgpt.com');
  assert.equal(deniedLoc.searchParams.get('error'), 'access_denied');
  assert.equal(deniedLoc.searchParams.get('state'), state);
  ok('consent deny returns 302 access_denied with no-referrer');

  // Fresh consent approval with PKCE.
  const approveTx = await startConsent();
  const approved = await submitConsent(approveTx.handle, approveTx.cookie, { ownerSecret: secret });
  assert.equal(approved.status, 302, await approved.clone().text());
  assert.equal(approved.headers.get('referrer-policy'), 'no-referrer');
  const location = new URL(approved.headers.get('location'));
  assert.equal(location.origin, 'https://chatgpt.com');
  assert.equal(location.searchParams.get('state'), state);
  const code = location.searchParams.get('code');
  assert.ok(code);
  ok('owner consent with PKCE');

  assert.ok((await submitConsent(approveTx.handle, approveTx.cookie, { ownerSecret: secret })).status >= 400);
  ok('consent handle is non-reusable');

  const exchange = await fetch('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, code,
      redirect_uri: redirect, code_verifier: verifier, resource: origin + '/mcp'
    })
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  const token = await exchange.json();
  assert.ok(token.access_token && token.refresh_token);
  savedToken = token;
  ok('OAuth token exchange');

  const authenticated = { ...headers, Authorization: 'Bearer ' + token.access_token };
  const init = await postJSON('/mcp', { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } } }, authenticated);
  assert.equal(init.status, 200, await init.clone().text());
  assert.equal(init.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await init.json()).result.serverInfo.name, 'qq-mail-mcp');
  ok('authenticated MCP initialize');

  const batchResp = await postJSON('/mcp', [{ jsonrpc: '2.0', id: 20, method: 'tools/list' }], authenticated);
  assert.equal(batchResp.status, 400);
  assert.equal(batchResp.headers.get('cache-control'), 'no-store');
  assert.equal(batchResp.headers.get('referrer-policy'), 'no-referrer');
  ok('JSON-RPC batch array rejected on /mcp');

  const tools = await postJSON('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, authenticated);
  assert.equal(tools.status, 200, await tools.clone().text());
  const listed = (await tools.json()).result.tools;
  assert.equal(listed.length, 6);
  assert.ok(listed.every(t => t.annotations.readOnlyHint));
  ok('six read-only tools exposed');

  const crossOrigin = await postJSON('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { ...authenticated, Origin: 'https://evil.example.test' });
  assert.equal(crossOrigin.status, 403);
  ok('cross-origin MCP request rejected');

  const call = await postJSON('/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_mailboxes', arguments: {} } }, authenticated);
  const body = (await call.json()).result;
  assert.ok(body.isError);
  assert.match(body.content[0].text, /not configured/);
  ok('missing mail secrets fails closed');

  // Snapshot KV to test AUTH_EPOCH revocation in a fresh Worker instance with AUTH_EPOCH='2'.
  for (const k of (await kv.list()).keys) {
    const val = await kv.get(k.name);
    if (val !== null) kvSnapshot.push([k.name, val]);
  }
} finally { await mf.dispose(); }

// Verify AUTH_EPOCH revocation returns 401 + WWW-Authenticate on /mcp and revokes grant on refresh.
const mfEpoch2 = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler-build/index.js',
  compatibilityDate: '2026-12-20',
  compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
  kvNamespaces: ['OAUTH_KV'],
  bindings: { ...baseBindings, AUTH_EPOCH: '2' }
}));
try {
  const kv2 = await mfEpoch2.getKVNamespace('OAUTH_KV');
  for (const [k, v] of kvSnapshot) await kv2.put(k, v);

  const e2Fetch = (path, init = {}) => mfEpoch2.dispatchFetch(origin + path, { redirect: 'manual', ...init });
  const revokedMcp = await e2Fetch('/mcp', {
    method: 'POST',
    headers: { ...headers, Authorization: 'Bearer ' + savedToken.access_token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' })
  });
  assert.equal(revokedMcp.status, 401);
  const wwwAuth = revokedMcp.headers.get('www-authenticate') || '';
  assert.match(wwwAuth, /error="invalid_token"/);
  assert.match(wwwAuth, new RegExp(`resource_metadata="${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.well-known/oauth-protected-resource/mcp"`));
  assert.equal(revokedMcp.headers.get('cache-control'), 'no-store');
  ok('AUTH_EPOCH bump returns 401 with WWW-Authenticate on /mcp');

  const revokedRefresh = await e2Fetch('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: savedClientId,
      refresh_token: savedToken.refresh_token,
      resource: origin + '/mcp'
    })
  });
  assert.equal(revokedRefresh.status, 400);
  assert.equal((await revokedRefresh.json()).error, 'invalid_grant');
  const remainingGrants = (await kv2.list({ prefix: 'grant:' })).keys;
  assert.equal(remainingGrants.length, 0, 'invalid_grant must revoke grant from KV');
  ok('AUTH_EPOCH bump revokes grant on refresh token exchange');
} finally { await mfEpoch2.dispose(); }

// Verify native workerd per-IP (/64 IPv6), global POST, /oauth/token, and /mcp rate limiting.
const mfLimit = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler-build/index.js',
  compatibilityDate: '2026-12-20',
  compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
  kvNamespaces: ['OAUTH_KV'],
  ratelimits: {
    OAUTH_REGISTER_LIMITER: { namespace_id: '1003', simple: { limit: 2, period: 60 } },
    OAUTH_AUTHORIZE_LIMITER: { namespace_id: '1004', simple: { limit: 2, period: 60 } },
    OAUTH_TOKEN_LIMITER: { namespace_id: '1013', simple: { limit: 2, period: 60 } },
    MCP_LIMITER: { namespace_id: '1014', simple: { limit: 2, period: 60 } }
  },
  bindings: baseBindings
}));
try {
  const rlFetch = (path, init = {}) => mfLimit.dispatchFetch(origin + path, { redirect: 'manual', ...init });
  const rlReg = (ip) => rlFetch('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({
      client_name: 'RL test', redirect_uris: [redirect],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
    })
  });
  const kv = await mfLimit.getKVNamespace('OAUTH_KV');
  assert.notEqual((await rlFetch('/oauth/register', { method: 'OPTIONS', headers: { 'CF-Connecting-IP': '2001:db8:abcd:12::1' } })).status, 429);
  assert.equal((await rlReg('2001:db8:abcd:12::1')).status, 201);
  assert.equal((await rlReg('2001:db8:abcd:12::2')).status, 201);
  const keysBefore = (await kv.list()).keys.length;
  // Same IPv6 /64 prefix hits per-IP limit without KV writes.
  const blockedRegV6 = await rlReg('2001:db8:abcd:12::3');
  assert.equal(blockedRegV6.status, 429);
  assert.equal(blockedRegV6.headers.get('retry-after'), '60');
  assert.equal((await blockedRegV6.json()).error, 'too_many_requests');
  assert.equal((await kv.list()).keys.length, keysBefore, 'blocked registration must not write KV');
  // Distinct IPv4 hits global registration bucket without KV writes.
  const blockedRegGlobal = await rlReg('198.51.100.2');
  assert.equal(blockedRegGlobal.status, 429);
  assert.equal((await kv.list()).keys.length, keysBefore, 'globally blocked registration must not write KV');
  ok('IPv6 /64 and global rate limit protect /oauth/register without KV writes');

  // Global POST /authorize rate limit across distinct IPs.
  assert.notEqual((await rlFetch('/authorize', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.10' } })).status, 429);
  assert.notEqual((await rlFetch('/authorize', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.11' } })).status, 429);
  const blockedAuthGlobal = await rlFetch('/authorize', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.12' } });
  assert.equal(blockedAuthGlobal.status, 429);
  assert.equal(blockedAuthGlobal.headers.get('retry-after'), '60');
  assert.equal((await rlFetch('/health', { headers: { 'CF-Connecting-IP': '198.51.100.12' } })).status, 200);
  ok('global POST /authorize rate limit blocks across distinct IPs while keeping /health open');

  // /oauth/token rate limit.
  assert.notEqual((await rlFetch('/oauth/token', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.20' } })).status, 429);
  assert.notEqual((await rlFetch('/oauth/token', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.20' } })).status, 429);
  const blockedToken = await rlFetch('/oauth/token', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.20' } });
  assert.equal(blockedToken.status, 429);
  assert.equal(blockedToken.headers.get('retry-after'), '60');
  ok('rate limit protects /oauth/token');

  // /mcp rate limit.
  assert.equal((await rlFetch('/mcp', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.30' } })).status, 401);
  assert.equal((await rlFetch('/mcp', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.30' } })).status, 401);
  const blockedMcp = await rlFetch('/mcp', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.30' } });
  assert.equal(blockedMcp.status, 429);
  assert.equal(blockedMcp.headers.get('retry-after'), '60');
  ok('rate limit protects /mcp');

  console.log('OAuth + rate limit integration: ' + count + ' checks passed');
} finally { await mfLimit.dispose(); }
