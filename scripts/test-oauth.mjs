// Real bundled Worker exercised in workerd with an in-memory KV and synthetic
// owner secret. No connection to QQ, no external network or real credentials.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
const origin='https://qq-mail-mcp.example.test';
const secret=randomBytes(32).toString('hex');
const state=randomBytes(16).toString('hex');
const redirect='https://chatgpt.com/connector/oauth/synthetic-test';
const verifier=randomBytes(48).toString('base64url');
const challenge=createHash('sha256').update(verifier).digest('base64url');
const mf=new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler-build/index.js',
  compatibilityDate:'2026-12-20',compatibilityFlags:['nodejs_compat'],
  kvNamespaces:['OAUTH_KV'],
  bindings:{PUBLIC_ORIGIN:origin,OWNER_LOGIN_SECRET:secret,AUTH_EPOCH:'1',
    ALLOWED_REDIRECT_ORIGINS:'https://chatgpt.com',ALLOWED_MCP_ORIGINS:'https://chatgpt.com',ALLOW_LOOPBACK_REDIRECTS:'false'}
}));
const fetch=(path,init={})=>mf.dispatchFetch(origin+path,{redirect:'manual',...init});
const postJSON=(path,body,headers={})=>fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
const headers={Accept:'application/json, text/event-stream','Content-Type':'application/json'};
let count=0; const ok=(label)=>{count++;console.log('PASS '+label)};
try {
  const health=await fetch('/health'); assert.equal(health.status,200);assert.equal((await health.json()).mode,'read-only');ok('health without secrets');
  const noauth=await postJSON('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},headers);assert.equal(noauth.status,401);ok('unauthenticated MCP blocked');
  const discovery=await fetch('/.well-known/oauth-authorization-server');
  assert.equal(discovery.status,200);
  const metadata=await discovery.json();
  assert.equal(metadata.issuer,origin);
  assert.ok(metadata.scopes_supported.includes('mail:read'));ok('OAuth discovery advertises read-only scope');
  const register=async(callback)=>{
    const resp=await postJSON('/oauth/register',{client_name:'Synthetic ChatGPT test',redirect_uris:[callback],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']});
    assert.equal(resp.status,201,await resp.clone().text());return (await resp.json()).client_id;
  };
  const clientId=await register(redirect);ok('dynamic public-client registration');
  function authURL(clientID,callback=redirect,scope='mail:read') {
    return '/authorize?'+new URLSearchParams({response_type:'code',client_id:clientID,redirect_uri:callback,scope,state,code_challenge:challenge,code_challenge_method:'S256',resource:origin+'/mcp'});
  }
  const badClient=await register('https://evil.example.test/callback');
  const deniedRedirect=await fetch(authURL(badClient,'https://evil.example.test/callback'));assert.equal(deniedRedirect.status,403);ok('unapproved callback rejected');
  const broad=await fetch(authURL(clientId,redirect,'mail:read mail:send'));assert.ok(broad.status>=400);ok('extra scope rejected');
  const auth=await fetch(authURL(clientId));
  assert.equal(auth.status,200,await auth.clone().text());
  assert.equal(auth.headers.get('referrer-policy'),'same-origin');
  assert.match(auth.headers.get('content-security-policy') || '',/form-action 'self' https:\/\/chatgpt\.com/);
  const cookie=auth.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
  const html=await auth.text(); const handle=html.match(/name="handle" value="([^"]+)"/)?.[1];assert.ok(handle && cookie);
  const submit=(ownerSecret, originHeader=origin, cookieHeader=cookie)=>fetch('/authorize',{method:'POST',headers:{Origin:originHeader,Cookie:cookieHeader,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle,decision:'approve',owner_secret:ownerSecret})});
  assert.equal((await submit(secret,'https://attacker.example.test')).status,403);ok('cross-origin consent rejected');
  assert.equal((await submit('wrong-secret')).status,403);ok('incorrect owner secret rejected');
  const approved=await submit(secret);
  assert.equal(approved.status,302,await approved.clone().text());
  const location=new URL(approved.headers.get('location'));assert.equal(location.origin,'https://chatgpt.com');
  assert.equal(location.searchParams.get('state'),state);const code=location.searchParams.get('code');assert.ok(code);ok('owner consent with PKCE');
  assert.ok((await submit(secret)).status>=400);ok('consent handle is non-reusable');
  const exchange=await fetch('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,code,redirect_uri:redirect,code_verifier:verifier,resource:origin+'/mcp'})});
  assert.equal(exchange.status,200,await exchange.clone().text());
  const token=await exchange.json();assert.ok(token.access_token);ok('OAuth token exchange');
  const authenticated={...headers,Authorization:'Bearer '+token.access_token};
  const init=await postJSON('/mcp',{jsonrpc:'2.0',id:2,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'synthetic',version:'1'}}},authenticated);
  assert.equal(init.status,200,await init.clone().text());assert.equal((await init.json()).result.serverInfo.name,'qq-mail-mcp');ok('authenticated MCP initialize');
  const tools=await postJSON('/mcp',{jsonrpc:'2.0',id:3,method:'tools/list'},authenticated);
  assert.equal(tools.status,200,await tools.clone().text());const listed=(await tools.json()).result.tools;
  assert.equal(listed.length,5);assert.ok(listed.every(t=>t.annotations.readOnlyHint));ok('five read-only tools exposed');
  const crossOrigin=await postJSON('/mcp',{jsonrpc:'2.0',id:4,method:'tools/list'},{...authenticated,Origin:'https://evil.example.test'});
  assert.equal(crossOrigin.status,403);ok('cross-origin MCP request rejected');
  const call=await postJSON('/mcp',{jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'list_mailboxes',arguments:{}}},authenticated);
  const body=(await call.json()).result;assert.ok(body.isError);assert.match(body.content[0].text,/not configured/);ok('missing mail secrets fails closed');
  console.log('OAuth integration: '+count+' checks passed');
} finally {await mf.dispose();}

// Verify native workerd IP rate limiting on /oauth/register and /authorize.
const mfLimit=new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler-build/index.js',
  compatibilityDate:'2026-12-20',compatibilityFlags:['nodejs_compat'],
  kvNamespaces:['OAUTH_KV'],
  ratelimits:{
    OAUTH_REGISTER_LIMITER:{namespace_id:'1003',simple:{limit:2,period:60}},
    OAUTH_AUTHORIZE_LIMITER:{namespace_id:'1004',simple:{limit:2,period:60}},
  },
  bindings:{PUBLIC_ORIGIN:origin,OWNER_LOGIN_SECRET:secret,AUTH_EPOCH:'1',
    ALLOWED_REDIRECT_ORIGINS:'https://chatgpt.com',ALLOWED_MCP_ORIGINS:'https://chatgpt.com',ALLOW_LOOPBACK_REDIRECTS:'false'}
}));
try {
  const rlFetch=(path,init={})=>mfLimit.dispatchFetch(origin+path,{redirect:'manual',...init});
  const rlReg=(ip)=>rlFetch('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':ip},body:JSON.stringify({client_name:'RL test',redirect_uris:[redirect],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']})});
  const kv=await mfLimit.getKVNamespace('OAUTH_KV');
  assert.notEqual((await rlFetch('/oauth/register',{method:'OPTIONS',headers:{'CF-Connecting-IP':'198.51.100.1'}})).status,429);
  assert.equal((await rlReg('198.51.100.1')).status,201);
  assert.equal((await rlReg('198.51.100.1')).status,201);
  const keysBefore=(await kv.list()).keys.length;
  const blockedReg=await rlReg('198.51.100.1');
  assert.equal(blockedReg.status,429);
  assert.equal(blockedReg.headers.get('retry-after'),'60');
  assert.equal((await blockedReg.json()).error,'too_many_requests');
  assert.equal((await kv.list()).keys.length,keysBefore,'blocked registration must not write KV');
  assert.equal((await rlReg('198.51.100.2')).status,201);
  ok('IP rate limit protects /oauth/register without KV writes');

  assert.notEqual((await rlFetch('/authorize',{method:'GET',headers:{'CF-Connecting-IP':'198.51.100.9'}})).status,429);
  assert.notEqual((await rlFetch('/authorize',{method:'POST',headers:{'CF-Connecting-IP':'198.51.100.9'}})).status,429);
  const blockedAuth=await rlFetch('/authorize',{method:'POST',headers:{'CF-Connecting-IP':'198.51.100.9'}});
  assert.equal(blockedAuth.status,429);
  assert.equal(blockedAuth.headers.get('retry-after'),'60');
  assert.equal((await rlFetch('/health',{headers:{'CF-Connecting-IP':'198.51.100.9'}})).status,200);
  assert.equal((await rlFetch('/mcp',{method:'POST',headers:{'CF-Connecting-IP':'198.51.100.9'}})).status,401);
  ok('IP rate limit protects /authorize while keeping /health and /mcp open');
  console.log('Rate limit integration: all checks passed');
} finally {await mfLimit.dispose();}
