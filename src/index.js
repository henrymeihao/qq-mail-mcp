import { OAuthProvider, OAuthError } from '@cloudflare/workers-oauth-provider';
import { timingSafeEqual } from 'node:crypto';
import { handleMcp } from './mcp.js';
import { sanitizeText } from './mail.js';
import { rateLimitIpKey } from './rate-limit.js';

const SCOPE = 'mail:read';
const OWNER = 'mail-owner';
const DEFAULT_ALLOWED_ORIGINS = 'https://chatgpt.com,https://chat.openai.com';
const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const MAX_DCR_BODY_BYTES = 4096;
const MAX_DCR_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME_CHARS = 120;

const providerCache = new Map();

function configuredOrigin(env) {
  try {
    const u = new URL(env.PUBLIC_ORIGIN);
    if (u.protocol !== 'https:' || u.origin !== env.PUBLIC_ORIGIN || u.username || u.password) return null;
    return u.origin;
  } catch { return null; }
}
function parseOriginList(raw) {
  return String(raw ?? DEFAULT_ALLOWED_ORIGINS)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}
function redirectAllowed(uri, env) {
  try {
    if (typeof uri !== 'string') return false;
    const url = new URL(uri);
    const allowed = parseOriginList(env.ALLOWED_REDIRECT_ORIGINS);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === 'https:' && allowed.includes(url.origin)) return true;
    return env.ALLOW_LOOPBACK_REDIRECTS === 'true' && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && Boolean(url.port);
  } catch { return false; }
}
function apiOriginAllowed(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return true; // server-to-server MCP traffic
  const origins = parseOriginList(env.ALLOWED_MCP_ORIGINS);
  return origin === configuredOrigin(env) || origins.includes(origin);
}
function authorized(ctx) {
  return ctx.props?.owner === OWNER &&
    ctx.auth?.userId === OWNER &&
    Array.isArray(ctx.auth?.scope) && ctx.auth.scope.includes(SCOPE);
}
async function secretMatches(candidate, secret) {
  if (typeof candidate !== 'string' || candidate.length > 256 || typeof secret !== 'string' || secret.length < 32 || secret.length > 256) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(candidate)), crypto.subtle.digest('SHA-256', enc.encode(secret))]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}
function htmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
}
function formActionPolicy(redirectUri, env) {
  const sources = new Set(["'self'"]);
  for (const raw of parseOriginList(env.ALLOWED_REDIRECT_ORIGINS)) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:') sources.add(u.origin);
    } catch {}
  }
  try { sources.add(new URL(redirectUri).origin); } catch {}
  return [...sources].join(' ');
}
function page(text, headers = new Headers(), status = 200, formAction = "'self'", referrerPolicy = 'same-origin') {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', referrerPolicy);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action " + formAction + "; base-uri 'none'; frame-ancestors 'none'");
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QQ Mail MCP · 授权</title><style>body{font:16px system-ui,sans-serif;background:#f6f8fa;color:#182230;max-width:540px;margin:10vh auto;padding:24px}main{background:white;padding:26px;border-radius:16px;border:1px solid #dde1e7}h1{font-size:24px;margin-top:0}label{display:block;margin:18px 0}input[type=password]{display:block;width:100%;box-sizing:border-box;padding:12px;margin:8px 0;border:1px solid #a0a8b3;border-radius:6px}button{padding:10px 18px;border:0;border-radius:7px;cursor:pointer;margin-right:8px;background:#12664f;color:white}button.secondary{background:#e6e8ec;color:#222}code{overflow-wrap:anywhere}small{color:#555}.warn{background:#fff8e6;border:1px solid #e0b24c;border-radius:8px;padding:10px 12px;color:#5c3d00}</style><main>' + text + '</main></html>', { headers, status });
}
function authError(message = '请求无效或已过期。请返回客户端重新发起连接。', status = 400, headers = new Headers()) {
  headers.delete('Location');
  return page('<h1>未授权</h1><p>' + htmlEscape(message) + '</p>', headers, status, "'self'", 'no-referrer');
}
async function consent(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  if (!env.OWNER_LOGIN_SECRET || env.OWNER_LOGIN_SECRET.length < 32) return authError('尚未设置所有者登录密钥。', 503);
  if (request.method === 'GET') {
    const authorization = await oauth.parseAuthRequest(request);
    if (!redirectAllowed(authorization.redirectUri, env)) return authError('此客户端回调地址未在允许列表内。', 403);
    if (authorization.codeChallengeMethod !== 'S256' || !authorization.codeChallenge) return authError('客户端必须支持 PKCE S256。', 400);
    if (authorization.scope.some(x => x !== SCOPE && x !== 'offline_access')) return authError('不支持请求中的额外权限。', 400);
    const details = await oauth.describeConsent(authorization);
    const pending = await oauth.beginConsent(authorization);
    const safeClientName = sanitizeText(details.clientName, { multiline: false }).trim().slice(0, MAX_CLIENT_NAME_CHARS) || '(unnamed client)';
    const safeClientDomain = details.clientDomain ? sanitizeText(details.clientDomain, { multiline: false }).trim().slice(0, MAX_CLIENT_NAME_CHARS) : '';
    const loopbackWarning = details.redirectIsLoopback
      ? '<p class="warn"><strong>本地回环回调警告：</strong>该回调指向本机 loopback 地址，本机上任意进程都可能监听该端口。请仅在你刚刚主动启动可信本地客户端时批准。</p>'
      : '';
    // Client-supplied metadata is always sanitized and escaped. Do not show or fetch logos.
    return page('<h1>授权 QQ 邮箱只读访问</h1><p>客户端：<strong>' + htmlEscape(safeClientName) + '</strong></p><p>回调地址：<code>' + htmlEscape(authorization.redirectUri) + '</code></p>' +
      (safeClientDomain ? '<p>客户端域名：' + htmlEscape(safeClientDomain) + '</p>' : '<p><small>客户端名称由对方声明，不是身份认证。</small></p>') +
      loopbackWarning +
      '<p>权限：<strong>mail:read</strong>（查询文件夹、搜索邮件、读取正文和文本/HTML/PDF/图片附件；不能发送、删除或标记已读）。</p>' +
      '<p>仅在你刚刚主动发起连接时批准。请使用你自己设置的所有者密钥，<strong>不是 QQ 邮箱授权码</strong>。</p>' +
      '<form method="post" action="/authorize"><input type="hidden" name="handle" value="' + htmlEscape(pending.handle) + '"><label>所有者密钥<input name="owner_secret" type="password" maxlength="256" autocomplete="current-password"></label><button name="decision" value="approve">批准只读访问</button><button class="secondary" name="decision" value="deny">拒绝</button></form>', pending.headers, 200, formActionPolicy(authorization.redirectUri, env), 'same-origin');
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...NO_STORE, Allow: 'GET, POST' } });
  if (request.headers.get('Origin') !== configuredOrigin(env)) return authError('跨站请求已拒绝。', 403);
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return authError('无效表单。');
  // Bound the consent request before parsing, without logging any credential.
  const reader = request.body?.getReader();
  let n = 0; const chunks = [];
  if (!reader) return authError();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > 8192) { await reader.cancel(); return authError('表单过大。', 413); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(n);
  let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const form = new URLSearchParams(new TextDecoder().decode(bytes));
  const handle = form.get('handle');
  if (!handle || handle.length > 2048) return authError();
  if (form.get('decision') === 'deny') {
    // Official OAuth library checks and consumes the short-lived browser-bound consent handle.
    const denied = await oauth.denyConsent(request, handle);
    if (!redirectAllowed(denied.request.redirectUri, env)) {
      return authError('此客户端回调地址未在允许列表内。', 403, denied.headers);
    }
    denied.headers.set('Cache-Control', 'no-store');
    denied.headers.set('X-Content-Type-Options', 'nosniff');
    denied.headers.set('Referrer-Policy', 'no-referrer');
    return new Response(null, { status: 302, headers: denied.headers });
  }
  // Consume the browser-bound handle BEFORE checking owner_secret to prevent
  // handle-less secret-guessing oracles and ensure failed attempts consume the handle.
  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  if (form.get('decision') !== 'approve' || !(await secretMatches(form.get('owner_secret'), env.OWNER_LOGIN_SECRET))) {
    return authError('所有者密钥错误。请返回客户端重新发起授权。', 403, approved.headers);
  }
  if (!redirectAllowed(approved.request.redirectUri, env) || approved.request.codeChallengeMethod !== 'S256') {
    return authError('此客户端无法授权。', 403, approved.headers);
  }
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, userId: OWNER, metadata: {}, scope: [SCOPE],
    // Only identity and an operator-controlled revocation epoch; never mail credentials.
    props: { owner: OWNER, epoch: env.AUTH_EPOCH || '1' }
  });
  approved.headers.set('Location', redirectTo);
  approved.headers.set('Cache-Control', 'no-store');
  approved.headers.set('X-Content-Type-Options', 'nosniff');
  approved.headers.set('Referrer-Policy', 'no-referrer');
  return new Response(null, { status: 302, headers: approved.headers });
}
const publicHandler = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return Response.json({ status: 'ok', version: '0.3.0', mode: 'read-only' }, { headers: NO_STORE });
    if (path === '/authorize') {
      try { return await consent(request, env); } catch { return authError(); }
    }
    if (path === '/' && request.method === 'GET') return new Response('Private QQ Mail MCP. Connect through an OAuth-capable MCP client at /mcp.', { headers: NO_STORE });
    return new Response('Not found', { status: 404, headers: NO_STORE });
  }
};
const apiHandler = {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== '/mcp') return new Response('Not found', { status: 404, headers: NO_STORE });
    if (ctx.props?.epoch !== (env.AUTH_EPOCH || '1')) {
      const origin = configuredOrigin(env) || new URL(request.url).origin;
      return new Response('Unauthorized', {
        status: 401,
        headers: {
          ...NO_STORE,
          'WWW-Authenticate': `Bearer realm="OAuth", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
        }
      });
    }
    if (!authorized(ctx)) return new Response('Forbidden', { status: 403, headers: NO_STORE });
    if (!apiOriginAllowed(request, env)) return new Response('Forbidden origin', { status: 403, headers: NO_STORE });
    try { return await handleMcp(request, env); } catch { return new Response('MCP request failed safely', { status: 500, headers: NO_STORE }); }
  }
};

async function checkOAuthRateLimit(request, env, pathname) {
  if (request.method === 'OPTIONS') return null;
  const ip = rateLimitIpKey(request);
  if (pathname === '/oauth/register' && env.OAUTH_REGISTER_LIMITER) {
    const perIp = await env.OAUTH_REGISTER_LIMITER.limit({ key: 'qqmail:register:' + ip });
    const global = perIp.success && request.method === 'POST'
      ? await env.OAUTH_REGISTER_LIMITER.limit({ key: 'qqmail:register:global' })
      : { success: true };
    if (!perIp.success || !global.success) {
      return Response.json(
        { error: 'too_many_requests', error_description: 'Too many client registration requests. Retry after 60 seconds.' },
        { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } }
      );
    }
  }
  if (pathname === '/authorize' && env.OAUTH_AUTHORIZE_LIMITER) {
    const perIp = await env.OAUTH_AUTHORIZE_LIMITER.limit({ key: 'qqmail:authorize:' + ip });
    const global = perIp.success && request.method === 'POST'
      ? await env.OAUTH_AUTHORIZE_LIMITER.limit({ key: 'qqmail:authorize-post:global' })
      : { success: true };
    if (!perIp.success || !global.success) {
      return page('<h1>请求过于频繁</h1><p>授权请求次数过多，请 60 秒后重试。</p>', new Headers({ 'Retry-After': '60' }), 429, "'self'", 'no-referrer');
    }
  }
  if (pathname === '/oauth/token' && env.OAUTH_TOKEN_LIMITER) {
    const { success } = await env.OAUTH_TOKEN_LIMITER.limit({ key: 'qqmail:token:' + ip });
    if (!success) {
      return Response.json(
        { error: 'too_many_requests', error_description: 'Too many token requests. Retry after 60 seconds.' },
        { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } }
      );
    }
  }
  if (pathname === '/mcp' && env.MCP_LIMITER) {
    const { success } = await env.MCP_LIMITER.limit({ key: 'qqmail:mcp:' + ip });
    if (!success) {
      return Response.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests. Retry after 60 seconds.' }, id: null },
        { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } }
      );
    }
  }
  return null;
}

function getProvider(origin, env) {
  const redirectPolicyEnv = {
    ALLOWED_REDIRECT_ORIGINS: env.ALLOWED_REDIRECT_ORIGINS,
    ALLOW_LOOPBACK_REDIRECTS: env.ALLOW_LOOPBACK_REDIRECTS
  };
  const cacheKey = `${origin}\0${env.ALLOWED_REDIRECT_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS}\0${env.ALLOW_LOOPBACK_REDIRECTS ?? ''}`;
  let provider = providerCache.get(cacheKey);
  if (provider) return provider;
  if (providerCache.size >= 16) providerCache.clear();
  // Use Cloudflare's reviewed OAuth implementation for token issuance, PKCE,
  // discovery, registration, consent transaction and token validation.
  provider = new OAuthProvider({
    apiRoute: '/mcp', apiHandler, defaultHandler: publicHandler,
    authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [SCOPE], requiredScopes: [SCOPE],
    resourceMetadata: { resource: origin + '/mcp', authorization_servers: [origin] },
    accessTokenTTL: 3600, refreshTokenTTL: 2592000, clientRegistrationTTL: 7776000,
    // Dynamic registration supported; arbitrary CIMD document fetch disabled.
    clientIdMetadataDocumentEnabled: false,
    onError: () => {},
    clientRegistrationCallback: async ({ clientMetadata, request }) => {
      const reject = { code: 'invalid_client_metadata', status: 400, description: 'Redirect URI or client metadata not allowed' };
      try {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > MAX_DCR_BODY_BYTES) return reject;
      } catch {
        return reject;
      }
      const uris = clientMetadata?.redirect_uris;
      if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_DCR_REDIRECT_URIS) return reject;
      if (!uris.every(uri => typeof uri === 'string' && redirectAllowed(uri, redirectPolicyEnv))) return reject;
      if (clientMetadata.client_name !== undefined && (typeof clientMetadata.client_name !== 'string' || clientMetadata.client_name.length > MAX_CLIENT_NAME_CHARS)) {
        return reject;
      }
    },
    tokenExchangeCallback: async (options) => {
      if (options.props?.owner !== OWNER || options.props?.epoch !== (options.env.AUTH_EPOCH || '1')) {
        throw new OAuthError('invalid_grant', { description: 'Authorization epoch revoked' });
      }
    }
  });
  providerCache.set(cacheKey, provider);
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const origin = configuredOrigin(env);
    const reqUrl = new URL(request.url);
    if (!origin || reqUrl.origin !== origin || !env.OAUTH_KV) return new Response('Service not configured for this origin', { status: 503, headers: NO_STORE });
    const limited = await checkOAuthRateLimit(request, env, reqUrl.pathname);
    if (limited) return limited;
    const provider = getProvider(origin, env);
    return provider.fetch(request, env, ctx);
  }
};
