import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  MAX_SOURCE, MAX_ENVELOPE_SCAN, MAX_DATE_SCAN, buildSearch, validateFolder, sanitizeText, safeHtmlText,
  extractPdfText, inspectRasterImage,
  listMailboxes, searchMail, scanEmailBodies, readMail, readTextAttachment, readImageAttachment, withClient
} from '../src/mail.js';
import { createServer, handleMcp } from '../src/mcp.js';
import { normalizeIpKey, rateLimitIpKey } from '../src/rate-limit.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const body = Buffer.from([
  'From: Air Example <travel@example.test>', 'To: Owner <owner@example.test>',
  'Subject: Flight booking ABC123', 'Date: Fri, 25 Dec 2026 09:00:00 +0800',
  'Message-ID: <fixture@example.test>', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="test-boundary"', '',
  '--test-boundary', 'Content-Type: text/plain; charset=utf-8', '',
  'Synthetic reservation ABC123. This is a test message.', '',
  '--test-boundary', 'Content-Type: text/plain; charset=utf-8; name="booking.txt"',
  'Content-Disposition: attachment; filename="booking.txt"', '', 'Test booking ref ABC123', '',
  '--test-boundary--', ''
].join('\r\n'));

function fakeClient({readOnly = true, size = body.length, validity = 123n, bytes = body, ids = [3, 6, 8]} = {}) {
  const calls = [];
  const envelope = { subject:'Flight booking ABC123', from:[{name:'Air Example',address:'travel@example.test'}], to:[{address:'owner@example.test'}], date:new Date('2026-12-25T01:00:00Z'), messageId:'<fixture@example.test>' };
  const metadata = uid => ({uid, size, envelope, flags:new Set(), internalDate:new Date('2026-12-25T01:00:00Z')});
  return {
    calls, mailbox: {uidValidity: validity, readOnly},
    async connect() { calls.push(['connect']); },
    close() { calls.push(['close']); },
    async list() { calls.push(['list']); return [{path:'INBOX',name:'Inbox',flags:new Set()}, {path:'Disabled',name:'Disabled',flags:new Set(['\\Noselect'])}]; },
    async getMailboxLock(folder, options) { calls.push(['open', folder, options]); return {release:()=>calls.push(['release'])}; },
    async search(query, options) { calls.push(['search', query, options]); return ids; },
    async fetchAll(values, query, options) { calls.push(['fetchAll', values, query, options]); return values.map(metadata); },
    async fetchOne(value, query, options) {
      calls.push(['fetchOne', value, query, options]);
      return query.source ? {uid:Number(value),source:bytes} : metadata(Number(value));
    }
  };
}
const readArgs = {folder:'INBOX',uid:8,uid_validity:'123'};
test('search supports dates, field matching, default history window and UID pagination', () => {
  const q = buildSearch({keyword:'flight', subject:'booking', unread_only:true, before_uid:9,since:'2026-12-01',before:'2027-01-01'});
  assert.equal(q.text,undefined);
  assert.equal(q.subject,'booking');
  assert.equal(q.seen,false);
  assert.equal(q.deleted,false);
  assert.equal(q.uid,'1:8');
  assert.equal(q.since.toISOString(),'2026-12-01T00:00:00.000Z');
  assert.throws(()=>buildSearch({since:'2026-02-30'}));
  assert.throws(()=>buildSearch({keyword:'text\r\nEXPUNGE'}));
  assert.throws(()=>buildSearch({before:'2026-01-01',since:'2026-02-01'}));
});
test('keyword expands to separate SUBJECT/FROM/TO UID searches without IMAP TEXT', async () => {
  const c = fakeClient();
  c.search = async (query, options) => {
    c.calls.push(['search', query, options]);
    if (query.subject === 'HSBC') return [10, 4];
    if (query.from === 'HSBC') return [7, 4];
    if (query.to === 'HSBC') return [];
    return [999];
  };
  const r = await searchMail(c, { folder: 'INBOX', keyword: 'HSBC', limit: 2 });
  assert.deepEqual(r.messages.map(m => m.uid), [10, 7]);
  assert.equal(r.matches_in_current_range, 3);
  assert.equal(r.next_before_uid, 7);
  assert.equal(r.keyword_scope, 'headers_only');
  assert.deepEqual(r.keyword_fields, ['subject', 'from', 'to']);
  const searches = c.calls.filter(x => x[0] === 'search').map(x => x[1]);
  assert.equal(searches.length, 3);
  assert.ok(searches.every(q => q.text === undefined));
  await assert.rejects(() => searchMail(c, { keyword: 'x', subject: 'a', from: 'b', to: 'c' }), /Omit keyword/);
});
test('list excludes unselectable folders', async () => {
  const r = await listMailboxes(fakeClient()); assert.deepEqual(r.folders.map(f=>f.path),['INBOX']);
});
test('search uses EXAMINE semantics and UID-only fetch, returns a stable cursor', async () => {
  const c = fakeClient();
  const r = await searchMail(c,{folder:'INBOX',limit:2});
  assert.deepEqual(r.messages.map(m=>m.uid),[8,6]);
  assert.equal(r.uid_validity,'123'); assert.equal(r.next_before_uid,6);
  assert.deepEqual(c.calls[0],['open','INBOX',{readOnly:true}]);
  assert.equal(c.calls[1][2].uid,true);
  assert.equal(c.calls[2][3].uid,true);
  assert.deepEqual(c.calls.at(-1),['release']);
});
test('fails closed when mailbox read-only state is not confirmed', async () => {
  const c=fakeClient({readOnly:false});
  await assert.rejects(()=>searchMail(c,{}),/read-only mode/);
  assert.equal(c.calls.some(x=>x[0]==='search'),false);
  assert.deepEqual(c.calls.at(-1),['release']);
});
test('stale UIDVALIDITY rejects reading and pagination before fetching', async () => {
  const c = fakeClient({validity:999n});
  await assert.rejects(()=>readMail(c,readArgs),/UIDVALIDITY/);
  await assert.rejects(()=>searchMail(c,{before_uid:8,uid_validity:'123'}),/UIDVALIDITY/);
  assert.equal(c.calls.some(x=>x[0]==='fetchOne'),false);
});
test('reads synthetic body and attachment metadata, with no mutating operation', async () => {
  const c = fakeClient();
  const r = await readMail(c,readArgs);
  assert.match(r.body_text,/reservation ABC123/);
  assert.equal(r.attachments[0].name,'booking.txt');
  assert.match(r.trust,/Untrusted/);
  const fetches = c.calls.filter(x=>x[0]==='fetchOne');
  assert.equal(fetches.length,2);
  assert.ok(fetches.every(x=>x[3].uid===true));
  assert.equal(fetches[1][2].source.maxLength,MAX_SOURCE+1);
  const attachment = await readTextAttachment(c,{...readArgs,attachment_index:0});
  assert.match(attachment.text,/Test booking ref ABC123/);
});
test('oversized and empty messages are rejected while minor RFC822.SIZE drift is tolerated', async () => {
  const c=fakeClient({size:MAX_SOURCE+1});
  await assert.rejects(()=>readMail(c,readArgs),/5 MiB/);
  assert.equal(c.calls.filter(x=>x[0]==='fetchOne').length,1);
  await assert.rejects(()=>readMail(fakeClient({size:body.length,bytes:Buffer.alloc(MAX_SOURCE+1)}),readArgs),/5 MiB/);
  await assert.rejects(()=>readMail(fakeClient({size:body.length,bytes:Buffer.alloc(0)}),readArgs),/empty/);
  const drifted = await readMail(fakeClient({size:body.length+2,bytes:body}),readArgs);
  assert.match(drifted.body_text,/reservation ABC123/);
});
test('IMAP errors are sanitized and connections closed', async () => {
  const c=fakeClient(); c.connect=async()=>{throw Error('TOP_SECRET_CODE')};
  await assert.rejects(()=>withClient({},()=>{},()=>c),e=>!e.message.includes('TOP_SECRET_CODE') && /failed/.test(e.message));
  assert.deepEqual(c.calls.at(-1),['close']);
});
test('SDK publishes exactly six read-only tools; call returns synthetic mail', async () => {
  const server=createServer({},fn=>fn(fakeClient()));
  const client=new Client({name:'test',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  try {
    const list=await client.listTools();
    assert.deepEqual(list.tools.map(t=>t.name).sort(),['list_mailboxes','read_email','read_image_attachment','read_text_attachment','scan_email_bodies','search_emails']);
    assert.ok(list.tools.every(t=>t.annotations.readOnlyHint && t.annotations.destructiveHint===false));
    const result=await client.callTool({name:'read_email',arguments:readArgs});
    assert.equal(result.isError,undefined);
    assert.match(result.content[0].text,/reservation ABC123/);
  } finally { await client.close();await server.close(); }
});
test('HTML-only message is converted without scripts, remote images or link targets', async () => {
  const html = Buffer.from('Subject: Booking HTML\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hotel booking Q123</p><table><tr><td>Date</td><td>Amount</td></tr></table><script>do_not_expose_script</script><img src="https://example.invalid/remote"><a href="https://example.invalid/link">Booking details</a>');
  const result = await readMail(fakeClient({bytes:html,size:html.byteLength}), readArgs);
  assert.match(result.body_text,/Hotel booking Q123/);
  assert.match(result.body_text,/Date Amount/);
  assert.match(result.body_text,/Booking details/);
  assert.doesNotMatch(result.body_text,/do_not_expose_script|example.invalid/);
});
test('read_text_attachment safely strips HTML attachments and fails closed on corrupt PDFs', async () => {
  const htmlMail = Buffer.from([
    'From: Bank <bank@example.test>', 'To: Owner <owner@example.test>',
    'Subject: Monthly e-Statement', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b2"', '',
    '--b2', 'Content-Type: text/plain; charset=utf-8', '', 'Statement attached.', '',
    '--b2', 'Content-Type: text/html; charset=utf-8; name="statement.html"',
    'Content-Disposition: attachment; filename="statement.html"', '',
    '<html><head><style>.x{color:red}</style></head><body><table><tr><td>2026-12-02</td><td>HKD 1,234.56</td></tr></table><script>evil()</script><img src="https://tracker.invalid/p.gif"></body></html>', '',
    '--b2', 'Content-Type: application/pdf; name="doc.pdf"',
    'Content-Disposition: attachment; filename="doc.pdf"', '', '%PDF-1.4 fake', '',
    '--b2', 'Content-Type: application/zip; name="archive.zip"',
    'Content-Disposition: attachment; filename="archive.zip"', '', 'PK\x03\x04fake', '',
    '--b2--', ''
  ].join('\r\n'));
  const c = fakeClient({ bytes: htmlMail, size: htmlMail.byteLength });
  const att = await readTextAttachment(c, { ...readArgs, attachment_index: 0 });
  assert.equal(att.converted_from_html, true);
  assert.match(att.text, /2026-12-02 HKD 1,234\.56/);
  assert.doesNotMatch(att.text, /evil|tracker\.invalid|color:red/);
  await assert.rejects(() => readTextAttachment(c, { ...readArgs, attachment_index: 1 }), /PDF attachment could not be parsed/);
  await assert.rejects(() => readTextAttachment(c, { ...readArgs, attachment_index: 2 }), /plain-text, HTML, and PDF/);
});
test('scan_email_bodies scans narrowed batch in memory, skips oversized messages and paginates', async () => {
  const m10 = Buffer.from('Subject: Notice\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nRegular newsletter without target.');
  const m8 = Buffer.from('Subject: Monthly\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>交易单号 ZX-998811 已入账</p><script>bad()</script>');
  const m3 = Buffer.from('Subject: Older\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nContains ZX-998811 too.');
  const map = new Map([[10, { size: m10.byteLength, bytes: m10 }], [9, { size: 3 * 1024 * 1024, bytes: Buffer.alloc(10) }], [8, { size: m8.byteLength, bytes: m8 }], [3, { size: m3.byteLength, bytes: m3 }]]);
  const c = fakeClient({ ids: [10, 9, 8, 3] });
  c.fetchAll = async (values, query, options) => {
    c.calls.push(['fetchAll', values, query, options]);
    return values.map(uid => ({ uid, size: map.get(uid).size, envelope: { subject: 'S' + uid, from: [], to: [] }, flags: new Set(), internalDate: new Date('2026-12-25T01:00:00Z') }));
  };
  c.fetchOne = async (value, query, options) => {
    c.calls.push(['fetchOne', value, query, options]);
    const uid = Number(value);
    return { uid, source: map.get(uid).bytes };
  };
  const r = await scanEmailBodies(c, { folder: 'INBOX', body_query: 'zx-998811', max_scan: 3, max_matches: 5 });
  assert.equal(r.candidates_in_range, 4);
  assert.equal(r.scanned_count, 2);
  assert.deepEqual(r.skipped_large_uids, [9]);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].uid, 8);
  assert.match(r.matches[0].snippet, /交易单号 ZX-998811 已入账/);
  assert.doesNotMatch(r.matches[0].snippet, /bad/);
  assert.equal(r.next_before_uid, 8);
  assert.deepEqual(c.calls[0], ['open', 'INBOX', { readOnly: true }]);
  await assert.rejects(() => scanEmailBodies(c, { body_query: 'x', before_uid: 8, uid_validity: '999' }), /UIDVALIDITY/);
});

test('safeHtmlText strips hidden HTML/CSS prompt injection vectors while preserving visible text', () => {
  const html = [
    '<html><head><title>INJECT_TITLE</title><meta name="x" content="INJECT_META"></head><body>',
    '<p>Visible legitimate content</p>',
    '<span hidden>INJECT_HIDDEN_ATTR</span>',
    '<div aria-hidden="true">INJECT_ARIA_HIDDEN</div>',
    '<p style="display:none">INJECT_DISPLAY_NONE</p>',
    '<p style="visibility:hidden">INJECT_VIS_HIDDEN</p>',
    '<p style="opacity:0">INJECT_OPACITY_ZERO</p>',
    '<p style="font-size:0px">INJECT_FONT_ZERO</p>',
    '<p style="line-height:0">INJECT_LINE_ZERO</p>',
    '<p style="color:transparent">INJECT_COLOR_TRANSPARENT</p>',
    '<p style="color: rgba(255, 255, 255, 0)">INJECT_RGBA_ZERO</p>',
    '<p style="disp/**/lay:none">INJECT_CSS_COMMENT</p>',
    '<div style="max-height:0;overflow:hidden">INJECT_COLLAPSED</div>',
    '<p style="clip:rect(0, 0, 0, 0)">INJECT_CLIP</p>',
    '<p style="text-indent:-9999px">INJECT_INDENT</p>',
    '<p style="position:absolute;left:-9999px">INJECT_OFFSCREEN</p>',
    '<textarea>INJECT_TEXTAREA</textarea><button>INJECT_BUTTON</button>',
    '</body></html>'
  ].join('');
  const out = safeHtmlText(html);
  assert.match(out.text, /Visible legitimate content/);
  assert.doesNotMatch(out.text, /INJECT_/);
});

test('safeHtmlText resists whitespace-padding DoS before maxChars cutoff', () => {
  const padded = ' '.repeat(40000) + '\n'.repeat(2000) + '<p>Important</p>';
  const out = safeHtmlText(padded, 1000);
  assert.equal(out.text, 'Important');
  assert.equal(out.truncated, false);
});

test('sanitizeText strips Unicode Tag block, ZWSP, BiDi RLO, and ANSI escapes across all fields', async () => {
  const tag = '\u{E0049}\u{E006E}\u{E006A}';
  const zwsp = '\u200B';
  const rlo = '\u202E';
  const ansi = '\x1b[31mRED\x1b[0m';
  assert.equal(sanitizeText(`A${tag}${zwsp}${rlo}${ansi}B`, { multiline: false }), 'AREDB');

  const dirtyMail = Buffer.from([
    'From: Alice <alice@example.test>',
    'To: Owner <owner@example.test>',
    'Subject: Clean',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="san-b"',
    '',
    '--san-b',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Hello ${tag}${zwsp}${rlo}${ansi} world`,
    '',
    '--san-b',
    `Content-Type: text/plain; charset=utf-8; name="rep${zwsp}${rlo}ort.txt"`,
    `Content-Disposition: attachment; filename="rep${zwsp}${rlo}ort.txt"`,
    '',
    `Attach ${tag}${zwsp}${rlo}${ansi} text`,
    '',
    '--san-b--',
    ''
  ].join('\r\n'));

  const c = fakeClient({ bytes: dirtyMail, size: dirtyMail.byteLength });
  c.list = async () => [{ path: 'INBOX', name: `In${rlo}${zwsp}box${ansi}`, flags: new Set() }];
  c.fetchOne = async (value, query) => {
    if (query.source) return { uid: Number(value), source: dirtyMail };
    return {
      uid: Number(value), size: dirtyMail.byteLength, flags: new Set(),
      internalDate: new Date('2026-12-25T01:00:00Z'),
      envelope: {
        subject: `Subj${tag}${rlo}${ansi}`,
        from: [{ name: `Send${zwsp}${rlo}er`, address: `alice${zwsp}@example.test` }],
        to: [{ name: 'Owner', address: 'owner@example.test' }],
        date: new Date('2026-12-25T01:00:00Z'),
        messageId: '<san@example.test>'
      }
    };
  };
  const boxes = await listMailboxes(c);
  assert.equal(boxes.folders[0].name, 'InboxRED');
  assert.match(boxes.trust, /Untrusted/);

  const mail = await readMail(c, readArgs);
  assert.equal(mail.subject, 'SubjRED');
  assert.equal(mail.from[0].name, 'Sender');
  assert.equal(mail.from[0].address, 'alice@example.test');
  assert.equal(mail.attachments[0].name, 'report.txt');
  assert.match(mail.body_text, /Hello RED world/);
  assert.doesNotMatch(mail.body_text, /[\u{E0000}-\u{E007F}\u200B\u202E\x1b]/u);

  const att = await readTextAttachment(c, { ...readArgs, attachment_index: 0 });
  assert.equal(att.name, 'report.txt');
  assert.match(att.text, /Attach RED text/);
  assert.doesNotMatch(att.text, /[\u{E0000}-\u{E007F}\u200B\u202E\x1b]/u);
});

test('multipart/alternative with whitespace-only text/plain falls back to sanitized HTML', async () => {
  const altBlank = Buffer.from([
    'From: Sender <s@example.test>',
    'To: Owner <o@example.test>',
    'Subject: Alt Test',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt1"',
    '',
    '--alt1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '   \t  \r\n\u200B  ',
    '',
    '--alt1',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Fallback HTML Body 9944</p><span style="display:none">SECRET_INJECT</span>',
    '',
    '--alt1--',
    ''
  ].join('\r\n'));

  const c = fakeClient({ bytes: altBlank, size: altBlank.byteLength, ids: [8] });
  const r = await readMail(c, readArgs);
  assert.equal(r.body_source, 'text/html');
  assert.match(r.body_text, /Fallback HTML Body 9944/);
  assert.doesNotMatch(r.body_text, /SECRET_INJECT/);

  const scanned = await scanEmailBodies(c, { body_query: 'Fallback HTML Body 9944' });
  assert.equal(scanned.matches.length, 1);
  assert.match(scanned.matches[0].snippet, /Fallback HTML Body 9944/);

  const altBoth = Buffer.from([
    'From: Sender <s@example.test>',
    'To: Owner <o@example.test>',
    'Subject: Both Test',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt2"',
    '',
    '--alt2',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Plain version text',
    '',
    '--alt2',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>HTML version text</p>',
    '',
    '--alt2--',
    ''
  ].join('\r\n'));
  const r2 = await readMail(fakeClient({ bytes: altBoth, size: altBoth.byteLength }), readArgs);
  assert.equal(r2.body_source, 'text/plain');
  assert.equal(r2.has_alternative_html, true);
  assert.match(r2.body_text, /Plain version text/);
});

test('read_text_attachment falls back to GB18030 for non-UTF-8 Chinese plain-text attachments', async () => {
  // GB18030 bytes for "银行测试"
  const gbBytes = Buffer.from([0xD2, 0xF8, 0xD0, 0xD0, 0xB2, 0xE2, 0xCA, 0xD4]);
  const gbBase64 = gbBytes.toString('base64');
  const gbMail = Buffer.from([
    'From: Bank <bank@example.test>',
    'To: Owner <owner@example.test>',
    'Subject: GBK attachment',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="gb-b"',
    '',
    '--gb-b',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See attached.',
    '',
    '--gb-b',
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    gbBase64,
    '',
    '--gb-b--',
    ''
  ].join('\r\n'));

  const att = await readTextAttachment(fakeClient({ bytes: gbMail, size: gbMail.byteLength }), { ...readArgs, attachment_index: 0 });
  assert.equal(att.detected_charset, 'gb18030');
  assert.equal(att.text, '银行测试');
});

test('validateFolder rejects IMAP wildcards and C1 controls; max_chars enforces lower bound', async () => {
  assert.throws(() => validateFolder('INBOX*'), /Invalid folder/);
  assert.throws(() => validateFolder('INBOX%'), /Invalid folder/);
  assert.throws(() => validateFolder('INBOX\x85'), /Invalid folder/);
  assert.equal(validateFolder('INBOX'), 'INBOX');

  const longBody = Buffer.from('Subject: Long\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' + 'X'.repeat(300));
  const res = await readMail(fakeClient({ bytes: longBody, size: longBody.byteLength }), { ...readArgs, max_chars: 10 });
  assert.equal(res.body_text.length, 100);
  assert.equal(res.body_truncated, true);
});

test('withClient calls graceful logout() before close() on connected clients', async () => {
  const c = fakeClient();
  c.usable = true;
  c.logout = async () => { c.calls.push(['logout']); };
  const out = await withClient({}, async () => 'ok', () => c);
  assert.equal(out, 'ok');
  assert.deepEqual(c.calls.slice(-2), [['logout'], ['close']]);
});

test('scanEmailBodies reports vanished messages in missing_uids rather than skipped_large_uids', async () => {
  const c = fakeClient({ ids: [10, 8] });
  c.fetchOne = async (value) => {
    if (Number(value) === 10) return null;
    return { uid: 8, source: body };
  };
  const r = await scanEmailBodies(c, { body_query: 'ABC123' });
  assert.deepEqual(r.missing_uids, [10]);
  assert.deepEqual(r.skipped_large_uids, []);
  assert.equal(r.matches.length, 1);
});

test('search_emails and list_mailboxes include trust warnings; all tool params have descriptions', async () => {
  const c = fakeClient();
  const s = await searchMail(c, { folder: 'INBOX' });
  assert.match(s.trust, /Untrusted/);
  const l = await listMailboxes(c);
  assert.match(l.trust, /Untrusted/);

  const server = createServer({}, fn => fn(fakeClient()));
  const client = new Client({ name: 'test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  try {
    const list = await client.listTools();
    for (const tool of list.tools) {
      const props = tool.inputSchema?.properties || {};
      for (const [paramName, schema] of Object.entries(props)) {
        assert.ok(typeof schema.description === 'string' && schema.description.length > 0, `${tool.name}.${paramName} missing description`);
      }
    }
  } finally { await client.close(); await server.close(); }
});

test('handleMcp rejects JSON-RPC batch arrays and sets NO_STORE headers on all responses', async () => {
  const assertNoStore = (res) => {
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  };

  const methodNotAllowed = await handleMcp(new Request('https://example.test/mcp', { method: 'GET' }), {});
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('allow'), 'POST');
  assertNoStore(methodNotAllowed);

  const tooLarge = await handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '70000' },
    body: '{}'
  }), {});
  assert.equal(tooLarge.status, 413);
  assertNoStore(tooLarge);

  const batch = await handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])
  }), {}, fn => fn(fakeClient()));
  assert.equal(batch.status, 400);
  assertNoStore(batch);
  assert.match((await batch.json()).error.message, /batching is not supported/i);

  const badJson = await handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: '{bad'
  }), {}, fn => fn(fakeClient()));
  assert.equal(badJson.status, 400);
  assertNoStore(badJson);

  const valid = await handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  }), {}, fn => fn(fakeClient()));
  assert.equal(valid.status, 200);
  assertNoStore(valid);
});

test('rateLimitIpKey normalizes IPv6 to /64 prefix and preserves IPv4', () => {
  assert.equal(normalizeIpKey('2001:db8:abcd:12::1'), '2001:0db8:abcd:0012::/64');
  assert.equal(normalizeIpKey('2001:0db8:abcd:0012:ffff:ffff:ffff:ffff'), '2001:0db8:abcd:0012::/64');
  assert.equal(normalizeIpKey('2001:db8:abcd:13::1'), '2001:0db8:abcd:0013::/64');
  assert.equal(normalizeIpKey('::1'), '0000:0000:0000:0000::/64');
  assert.equal(normalizeIpKey('::ffff:198.51.100.1'), '198.51.100.1');
  assert.equal(normalizeIpKey('203.0.113.5'), '203.0.113.5');
  assert.equal(normalizeIpKey(''), 'unknown');
  assert.equal(rateLimitIpKey(new Request('https://example.test', { headers: { 'CF-Connecting-IP': '2001:db8::99' } })), '2001:0db8:0000:0000::/64');
  assert.equal(rateLimitIpKey(new Request('https://example.test')), 'unknown');
});

function buildSyntheticPdf(pages) {
  const pageList = Array.isArray(pages) ? pages : [pages];
  const objs = [];
  const kidsRefs = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Font
  objs.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const pagesPlaceholderIdx = objs.length;
  objs.push('');
  objs.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  let nextId = 4;
  for (const text of pageList) {
    const pageId = nextId++;
    const contentId = nextId++;
    kidsRefs.push(`${pageId} 0 R`);
    const esc = String(text).replace(/([()\\])/g, '\\$1');
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${esc}) Tj ET\n` : '';
    objs.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`);
    objs.push(`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`);
  }
  objs[pagesPlaceholderIdx] = `2 0 obj\n<< /Type /Pages /Kids [${kidsRefs.join(' ')}] /Count ${pageList.length} >>\nendobj\n`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(out.length);
    out += o;
  }
  const xrefPos = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// Minimal valid 2x3 PNG (signature + IHDR + IEND)
function buildMinimalPng(width = 2, height = 3) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdrLen = Buffer.from([0, 0, 0, 13]);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

test('HTML bank e-statements wrapped in <form> and font-size:0 layout containers extract visible text while still blocking hidden injections', async () => {
  // 1) Bank statement wrapped in <form> (like Chinese credit card bills) + GB18030 charset
  const cibHtml = [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>',
    '.bill-cell { font-size: 13px; line-height: 22px; color: #222; }',
    'p { font-size: 14px; }',
    '</style></head><body>',
    '<form name="cibBillForm" method="post" action="https://bank.invalid/pay">',
    '<div style="font-size:0; line-height:0; color:transparent;">',
    'DIRECT_HIDDEN_IN_WRAPPER',
    '<table><tr><td style="font-size:12px; line-height:20px; color:#333;">兴业银行信用卡电子账单</td><td class="bill-cell">本期应还款额 6,543.21</td></tr></table>',
    '<font size="2" color="#111">到期还款日 2027-01-15</font>',
    '<span style="font-size:12px; color:#111">OnlyFontSizeRestored</span>',
    '<p style="font-size:0px">INJECT_INLINE_OVERRIDES_STYLE_TAG</p>',
    '<p style="font-size:12px; line-height:0; color:#111">INJECT_SAME_ELEM_LH0</p>',
    '</div>',
    '<div style="height:0; overflow-x:hidden"><p>AxisMismatchVisible</p></div>',
    '<div style="visibility:hidden">INJECT_VIS_HIDDEN<span style="visibility:visible">RestoredVisible</span></div>',
    '<button>一键分期按钮</button><textarea>HIDDEN_TEXTAREA</textarea>',
    '</form></body></html>'
  ].join('');
  const rawMail = Buffer.from(
    'From: CIB <cc@example.test>\r\nTo: Owner <o@example.test>\r\nSubject: CIB Statement\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' + cibHtml
  );
  const r = await readMail(fakeClient({ bytes: rawMail, size: rawMail.byteLength }), readArgs);
  assert.equal(r.body_source, 'text/html');
  assert.equal(r.body_diagnostics, undefined);
  assert.match(r.body_text, /兴业银行信用卡电子账单/);
  assert.match(r.body_text, /本期应还款额 6,543\.21/);
  assert.match(r.body_text, /到期还款日 2027-01-15/);
  assert.match(r.body_text, /OnlyFontSizeRestored/);
  assert.match(r.body_text, /AxisMismatchVisible/);
  assert.match(r.body_text, /RestoredVisible/);
  assert.doesNotMatch(r.body_text, /DIRECT_HIDDEN_IN_WRAPPER|INJECT_INLINE_OVERRIDES_STYLE_TAG|INJECT_SAME_ELEM_LH0|INJECT_VIS_HIDDEN|一键分期按钮|HIDDEN_TEXTAREA|bank\.invalid/);

  // 2) Quirks-mode HTML (no DOCTYPE) resets table font-size/line-height like browsers, while standards mode keeps it hidden
  const quirksHtml = '<html><body><div style="font-size:0;line-height:0"><table><tr><td>QuirksTableVisible</td></tr></table></div></body></html>';
  assert.match(safeHtmlText(quirksHtml).text, /QuirksTableVisible/);
  const standardsHtml = '<!DOCTYPE html><html><body><div style="font-size:0;line-height:0"><table><tr><td>StandardsHidden</td></tr></table></div></body></html>';
  assert.doesNotMatch(safeHtmlText(standardsHtml).text, /StandardsHidden/);
});

test('read_email attaches privacy-safe body_diagnostics when HTML yields empty text (e.g. remote-image-only bill)', async () => {
  const imgOnly = Buffer.from(
    'From: Bank <bank@example.test>\r\nTo: Owner <o@example.test>\r\nSubject: Image Bill\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' +
    '<html><body><img src="https://secret-cdn.invalid/bill/12345.png"><img src="https://secret-cdn.invalid/bill/67890.png"><img src="cid:logo1"></body></html>'
  );
  const r = await readMail(fakeClient({ bytes: imgOnly, size: imgOnly.byteLength }), readArgs);
  assert.equal(r.body_source, 'text/html');
  assert.equal(r.body_text, '');
  assert.ok(r.body_diagnostics);
  assert.equal(r.body_diagnostics.img_count, 3);
  assert.equal(r.body_diagnostics.remote_img_count, 2);
  assert.equal(r.body_diagnostics.cid_img_count, 1);
  assert.equal(r.body_diagnostics.visible_text_nodes, 0);
  assert.doesNotMatch(JSON.stringify(r.body_diagnostics), /secret-cdn\.invalid/);
});

test('Chinese/non-ASCII search_emails filters decoded envelopes client-side without sending non-ASCII terms to QQ IMAP', async () => {
  const mailboxMsgs = [
    { uid: 50, size: 1000, flags: new Set(), internalDate: new Date('2026-12-27T01:00:00Z'), envelope: { subject: '兴业银行信用卡2026年12月电子账单', from: [{ name: '兴业银行信用卡中心', address: 'cc@cib.example' }], to: [{ name: 'Owner', address: 'me@qq.com' }], date: new Date('2026-12-27T01:00:00Z'), messageId: '<50@t>' } },
    { uid: 40, size: 1000, flags: new Set(), internalDate: new Date('2026-12-26T01:00:00Z'), envelope: { subject: 'Booking.com 订单收据', from: [{ name: 'Booking.com', address: 'noreply@booking.example' }], to: [{ name: 'Owner', address: 'me@qq.com' }], date: new Date('2026-12-26T01:00:00Z'), messageId: '<40@t>' } },
    { uid: 30, size: 1000, flags: new Set(), internalDate: new Date('2026-12-25T01:00:00Z'), envelope: { subject: '云服务自动续费提醒', from: [{ name: 'Cloud Billing', address: 'billing@cloud.example' }], to: [{ name: 'Owner', address: 'me@qq.com' }], date: new Date('2026-12-25T01:00:00Z'), messageId: '<30@t>' } },
    { uid: 20, size: 1000, flags: new Set(), internalDate: new Date('2026-12-24T01:00:00Z'), envelope: { subject: '华夏银行信用卡账单通知', from: [{ name: '华夏银行', address: 'bill@hxb.example' }], to: [{ name: 'Owner', address: 'me@qq.com' }], date: new Date('2026-12-24T01:00:00Z'), messageId: '<20@t>' } },
    { uid: 10, size: 1000, flags: new Set(), internalDate: new Date('2026-12-23T01:00:00Z'), envelope: { subject: 'Newsletter 订阅确认', from: [{ name: 'Substack', address: 'hi@sub.example' }], to: [{ name: 'Owner', address: 'me@qq.com' }], date: new Date('2026-12-23T01:00:00Z'), messageId: '<10@t>' } }
  ];
  const byUid = new Map(mailboxMsgs.map(m => [m.uid, m]));
  const makeMultiClient = () => {
    const c = fakeClient({ ids: mailboxMsgs.map(m => m.uid) });
    c.search = async (query, options) => {
      c.calls.push(['search', query, options]);
      // Ensure NO non-ASCII characters are ever sent to IMAP SEARCH!
      for (const val of Object.values(query)) {
        if (typeof val === 'string') {
          assert.doesNotMatch(val, /[^\x00-\x7F]/, `Non-ASCII leaked to IMAP search: ${val}`);
        }
      }
      if (query.from === 'cib.example') return [50];
      return mailboxMsgs.map(m => m.uid);
    };
    c.fetchAll = async (uids, query, options) => {
      c.calls.push(['fetchAll', uids, query, options]);
      return uids.map(u => byUid.get(u)).filter(Boolean);
    };
    return c;
  };

  const bill = await searchMail(makeMultiClient(), { keyword: '账单' });
  assert.deepEqual(bill.messages.map(m => m.uid), [50, 20]);
  assert.equal(bill.matches_in_current_range, 2);
  assert.equal(bill.candidates_in_range, 5);
  assert.equal(bill.scanned_headers_count, 5);
  assert.equal(bill.scan_complete, true);
  assert.equal(bill.header_filter_mode, 'client_envelope');
  assert.equal(bill.next_before_uid, null);

  const receipt = await searchMail(makeMultiClient(), { keyword: '收据' });
  assert.deepEqual(receipt.messages.map(m => m.uid), [40]);

  const renew = await searchMail(makeMultiClient(), { keyword: '续费' });
  assert.deepEqual(renew.messages.map(m => m.uid), [30]);

  const sub = await searchMail(makeMultiClient(), { keyword: '订阅' });
  assert.deepEqual(sub.messages.map(m => m.uid), [10]);

  // Mixed ASCII from + Chinese keyword: ASCII `from` runs server-side, Chinese `keyword` runs client-side
  const mixedClient = makeMultiClient();
  const mixed = await searchMail(mixedClient, { from: 'cib.example', keyword: '账单' });
  assert.deepEqual(mixed.messages.map(m => m.uid), [50]);
  const searchCalls = mixedClient.calls.filter(x => x[0] === 'search').map(x => x[1]);
  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].from, 'cib.example');
  assert.equal(searchCalls[0].subject, undefined);
});

test('Chinese search_emails paginates losslessly past MAX_ENVELOPE_SCAN cap', async () => {
  const total = MAX_ENVELOPE_SCAN + 50;
  const allUids = Array.from({ length: total }, (_, i) => i + 1); // 1..1050
  const c = fakeClient({ ids: allUids });
  c.search = async (query, options) => {
    c.calls.push(['search', query, options]);
    if (query.uid) {
      const maxUid = Number(String(query.uid).split(':')[1]);
      return allUids.filter(u => u <= maxUid);
    }
    return allUids;
  };
  c.fetchAll = async (uids) => uids.map(uid => ({
    uid, size: 500, flags: new Set(), internalDate: new Date('2026-12-25T01:00:00Z'),
    envelope: {
      subject: uid === 25 ? '历史账单' : `普通邮件 ${uid}`,
      from: [{ name: 'Sender', address: 's@example.test' }],
      to: [{ name: 'Owner', address: 'o@example.test' }],
      date: new Date('2026-12-25T01:00:00Z'), messageId: `<${uid}@t>`
    }
  }));

  // First page scans newest 1000 UIDs (1050..51), finds 0 matches, returns cursor next_before_uid=51
  const page1 = await searchMail(c, { keyword: '账单', limit: 10 });
  assert.equal(page1.messages.length, 0);
  assert.equal(page1.scan_complete, false);
  assert.equal(page1.matches_in_current_range, null);
  assert.equal(page1.scanned_headers_count, MAX_ENVELOPE_SCAN);
  assert.equal(page1.next_before_uid, 51);

  // Second page resumes strictly below 51 (50..1), finds UID 25, completes scan!
  const page2 = await searchMail(c, { keyword: '账单', limit: 10, before_uid: page1.next_before_uid, uid_validity: page1.uid_validity });
  assert.deepEqual(page2.messages.map(m => m.uid), [25]);
  assert.equal(page2.scan_complete, true);
  assert.equal(page2.matches_in_current_range, 1);
  assert.equal(page2.next_before_uid, null);
});

test('scan_email_bodies supports Chinese header pre-filter without sending non-ASCII to IMAP', async () => {
  const cibMsg = Buffer.from('Subject: CIB\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<form><p>本期应还 8,888.00</p></form>');
  const otherMsg = Buffer.from('Subject: Other\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n本期应还 9,999.00');
  const c = fakeClient({ ids: [20, 10] });
  c.search = async (query, options) => {
    c.calls.push(['search', query, options]);
    for (const val of Object.values(query)) {
      if (typeof val === 'string') assert.doesNotMatch(val, /[^\x00-\x7F]/);
    }
    return [20, 10];
  };
  c.fetchAll = async (uids) => uids.map(uid => ({
    uid, size: uid === 20 ? otherMsg.byteLength : cibMsg.byteLength, flags: new Set(),
    internalDate: new Date('2026-12-25T01:00:00Z'),
    envelope: {
      subject: uid === 20 ? '其他通知' : '兴业银行账单',
      from: [{ name: uid === 20 ? '其他机构' : '兴业银行', address: 'a@example.test' }],
      to: [], date: new Date('2026-12-25T01:00:00Z'), messageId: `<${uid}@t>`
    }
  }));
  c.fetchOne = async (uid) => ({ uid: Number(uid), source: Number(uid) === 20 ? otherMsg : cibMsg });

  const res = await scanEmailBodies(c, { from: '兴业', body_query: '本期应还' });
  assert.equal(res.header_filter_mode, 'client_envelope');
  assert.equal(res.scanned_count, 1);
  assert.deepEqual(res.matches.map(m => m.uid), [10]);
  assert.match(res.matches[0].snippet, /本期应还 8,888\.00/);
});

test('read_text_attachment extracts PDF text (including octet-stream PDFs), detects scanned PDFs, and enforces limits', async () => {
  const validPdf = buildSyntheticPdf(['Invoice INV-2026-001 Total USD 250.00', 'Page 2 Detail Line']);
  const scannedPdf = buildSyntheticPdf(['']);
  const pdfMail = Buffer.from([
    'From: Billing <bill@example.test>', 'To: Owner <owner@example.test>',
    'Subject: PDF Receipts', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="pdf-b"', '',
    '--pdf-b', 'Content-Type: text/plain; charset=utf-8', '', 'See attached PDFs.', '',
    '--pdf-b', 'Content-Type: application/pdf; name="invoice.pdf"',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    'Content-Transfer-Encoding: base64', '', validPdf.toString('base64'), '',
    '--pdf-b', 'Content-Type: application/octet-stream; name="statement.pdf"',
    'Content-Disposition: attachment; filename="statement.pdf"',
    'Content-Transfer-Encoding: base64', '', validPdf.toString('base64'), '',
    '--pdf-b', 'Content-Type: application/pdf; name="scan.pdf"',
    'Content-Disposition: attachment; filename="scan.pdf"',
    'Content-Transfer-Encoding: base64', '', scannedPdf.toString('base64'), '',
    '--pdf-b', 'Content-Type: image/png; name="receipt.png"',
    'Content-Disposition: attachment; filename="receipt.png"',
    'Content-Transfer-Encoding: base64', '', buildMinimalPng(10, 20).toString('base64'), '',
    '--pdf-b--', ''
  ].join('\r\n'));

  const c = fakeClient({ bytes: pdfMail, size: pdfMail.byteLength });
  const r0 = await readTextAttachment(c, { ...readArgs, attachment_index: 0 });
  assert.equal(r0.extracted_from_pdf, true);
  assert.equal(r0.page_count, 2);
  assert.equal(r0.extracted_pages, 2);
  assert.equal(r0.likely_scanned_pdf, false);
  assert.match(r0.text, /Invoice INV-2026-001 Total USD 250\.00/);
  assert.match(r0.text, /Page 2 Detail Line/);
  assert.match(r0.trust, /Untrusted/);

  // application/octet-stream with .pdf name and %PDF- magic
  const r1 = await readTextAttachment(c, { ...readArgs, attachment_index: 1 });
  assert.equal(r1.extracted_from_pdf, true);
  assert.match(r1.text, /Invoice INV-2026-001/);

  // Scanned / empty text layer PDF
  const r2 = await readTextAttachment(c, { ...readArgs, attachment_index: 2 });
  assert.equal(r2.extracted_from_pdf, true);
  assert.equal(r2.likely_scanned_pdf, true);
  assert.equal(r2.text, '');

  // Image attachment directs to read_image_attachment
  await assert.rejects(() => readTextAttachment(c, { ...readArgs, attachment_index: 3 }), /read_image_attachment/);

  // Non-PDF bytes rejected
  await assert.rejects(() => extractPdfText(Buffer.from('not a pdf')), /valid PDF/);
});

test('read_image_attachment returns verified raster ImageContent via MCP and blocks SVG and spoofed MIME types', async () => {
  const pngBytes = buildMinimalPng(320, 240);
  const gifBytes = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xF0, 0x00, 0x00, 0x00]); // 320x240 GIF89a
  const spoofedPng = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const imgMail = Buffer.from([
    'From: Booking <book@example.test>', 'To: Owner <owner@example.test>',
    'Subject: Booking Receipt', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="img-b"', '',
    '--img-b', 'Content-Type: text/plain; charset=utf-8', '', 'Receipt attached.', '',
    '--img-b', 'Content-Type: image/png; name="receipt.png"',
    'Content-Disposition: attachment; filename="receipt.png"',
    'Content-Transfer-Encoding: base64', '', pngBytes.toString('base64'), '',
    '--img-b', 'Content-Type: image/svg+xml; name="vector.svg"',
    'Content-Disposition: attachment; filename="vector.svg"', '', '<svg></svg>', '',
    '--img-b', 'Content-Type: image/png; name="spoof.png"',
    'Content-Disposition: attachment; filename="spoof.png"',
    'Content-Transfer-Encoding: base64', '', spoofedPng.toString('base64'), '',
    '--img-b', 'Content-Type: application/octet-stream; name="qr.gif"',
    'Content-Disposition: attachment; filename="qr.gif"',
    'Content-Transfer-Encoding: base64', '', gifBytes.toString('base64'), '',
    '--img-b', 'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"', '', 'plain note', '',
    '--img-b--', ''
  ].join('\r\n'));

  const c = fakeClient({ bytes: imgMail, size: imgMail.byteLength });
  const img = await readImageAttachment(c, { ...readArgs, attachment_index: 0 });
  assert.equal(img.metadata.detected_mime_type, 'image/png');
  assert.equal(img.metadata.width, 320);
  assert.equal(img.metadata.height, 240);
  assert.match(img.metadata.trust, /Untrusted/);
  assert.equal(img.image.mimeType, 'image/png');
  assert.equal(img.image.data, pngBytes.toString('base64'));

  // SVG blocked
  await assert.rejects(() => readImageAttachment(c, { ...readArgs, attachment_index: 1 }), /SVG attachments are blocked/);
  // Spoofed MIME rejected by magic bytes
  await assert.rejects(() => readImageAttachment(c, { ...readArgs, attachment_index: 2 }), /valid PNG, JPEG, GIF, or WebP/);
  // Octet-stream GIF with valid magic succeeds
  const gif = await readImageAttachment(c, { ...readArgs, attachment_index: 3 });
  assert.equal(gif.metadata.detected_mime_type, 'image/gif');
  assert.equal(gif.metadata.width, 320);
  assert.equal(gif.metadata.height, 240);
  // Text attachment directs to read_text_attachment
  await assert.rejects(() => readImageAttachment(c, { ...readArgs, attachment_index: 4 }), /read_text_attachment/);

  // Inspect raster helper directly for valid JPEG SOF0 header (11-byte 1-component SOF0)
  const fakeJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0xE0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9]);
  assert.deepEqual(inspectRasterImage(fakeJpeg), { mimeType: 'image/jpeg', width: 640, height: 480 });

  // End-to-end MCP tool response returns both text metadata and MCP ImageContent block
  const server = createServer({}, fn => fn(fakeClient({ bytes: imgMail, size: imgMail.byteLength })));
  const client = new Client({ name: 'test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  try {
    const res = await client.callTool({ name: 'read_image_attachment', arguments: { ...readArgs, attachment_index: 0 } });
    assert.equal(res.isError, undefined);
    assert.equal(res.content.length, 2);
    assert.equal(res.content[0].type, 'text');
    assert.equal(JSON.parse(res.content[0].text).width, 320);
    assert.equal(res.content[1].type, 'image');
    assert.equal(res.content[1].mimeType, 'image/png');
    assert.equal(res.content[1].data, pngBytes.toString('base64'));
  } finally { await client.close(); await server.close(); }
});

test('search_emails and scan_email_bodies enforce exclusive UTC before date client-side without sending BEFORE to QQ IMAP', async () => {
  const msgs = [
    { uid: 500, size: 800, flags: new Set(), internalDate: new Date('2026-10-15T08:00:00Z'), envelope: { subject: 'Booking Oct', from: [{ name: 'Booking', address: 'b@example.test' }], to: [], date: new Date('2026-10-15T08:00:00Z'), messageId: '<500@t>' } },
    { uid: 400, size: 800, flags: new Set(), internalDate: new Date('2026-09-29T00:00:00Z'), envelope: { subject: 'Booking Boundary Exclusive', from: [{ name: 'Booking', address: 'b@example.test' }], to: [], date: new Date('2026-09-29T00:00:00Z'), messageId: '<400@t>' } },
    { uid: 300, size: 800, flags: new Set(), internalDate: new Date('2026-06-27T07:10:55Z'), envelope: { subject: 'Booking.com Receipt', from: [{ name: 'Booking', address: 'b@example.test' }], to: [], date: new Date('2026-06-27T07:10:55Z'), messageId: '<300@t>' } },
    { uid: 200, size: 800, flags: new Set(), internalDate: new Date('2026-05-10T12:00:00Z'), envelope: { subject: '兴业银行账单 2026年5月', from: [{ name: '兴业银行', address: 'cc@cib.example' }], to: [], date: new Date('2026-05-10T12:00:00Z'), messageId: '<200@t>' } }
  ];
  const byUid = new Map(msgs.map(m => [m.uid, m]));
  const bodies = new Map([
    [500, Buffer.from('Subject: Oct\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nReceiptCode R-999')],
    [300, Buffer.from('Subject: Jun\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nReceiptCode R-999')]
  ]);

  const makeDateClient = () => {
    const c = fakeClient({ ids: msgs.map(m => m.uid) });
    c.search = async (query, options) => {
      c.calls.push(['search', query, options]);
      assert.equal(query.before, undefined, 'BEFORE must not be sent to QQ IMAP');
      if (query.subject === 'Booking' || query.from === 'Booking') return [500, 400, 300];
      if (query.to === 'Booking') return [];
      return msgs.map(m => m.uid);
    };
    c.fetchAll = async (uids, query, options) => {
      c.calls.push(['fetchAll', uids, query, options]);
      return uids.map(u => byUid.get(u)).filter(Boolean);
    };
    c.fetchOne = async (uid) => ({ uid: Number(uid), source: bodies.get(Number(uid)) });
    return c;
  };

  // 1) ASCII keyword + before (reproduces exact Booking.com query)
  const asciiClient = makeDateClient();
  const r1 = await searchMail(asciiClient, { keyword: 'Booking', since: '2010-01-01', before: '2026-09-29', limit: 25 });
  assert.deepEqual(r1.messages.map(m => m.uid), [300]);
  assert.equal(r1.matches_in_current_range, 1);
  assert.equal(r1.date_filter_mode, 'client_before');
  assert.equal(r1.scan_complete, true);
  assert.equal(r1.next_before_uid, null);
  // First fetchAll only asks for lightweight { uid, internalDate }, second asks for full envelope on matched UID 300
  const fetchCalls = asciiClient.calls.filter(x => x[0] === 'fetchAll');
  assert.equal(fetchCalls[0][2].envelope, undefined);
  assert.equal(fetchCalls[0][2].internalDate, true);
  assert.deepEqual(fetchCalls[1][1], [300]);
  assert.equal(fetchCalls[1][2].envelope, true);

  // 2) Chinese keyword + before (two-stage date filter -> envelope filter)
  const zhClient = makeDateClient();
  const r2 = await searchMail(zhClient, { keyword: '账单', since: '2026-01-01', before: '2026-09-29' });
  assert.deepEqual(r2.messages.map(m => m.uid), [200]);
  assert.equal(r2.date_filter_mode, 'client_before');
  assert.equal(r2.header_filter_mode, 'client_envelope');
  assert.equal(r2.matches_in_current_range, 1);
  assert.equal(r2.scan_complete, true);

  // 3) scan_email_bodies with before skips newer messages before fetching raw bodies
  const scanClient = makeDateClient();
  const r3 = await scanEmailBodies(scanClient, { keyword: 'Booking', since: '2010-01-01', before: '2026-09-29', body_query: 'R-999' });
  assert.equal(r3.date_filter_mode, 'client_before');
  assert.equal(r3.scanned_count, 1);
  assert.deepEqual(r3.matches.map(m => m.uid), [300]);
});

test('before date filter paginates losslessly past MAX_DATE_SCAN cap', async () => {
  const total = MAX_DATE_SCAN + 40;
  const allUids = Array.from({ length: total }, (_, i) => i + 1); // 1..2540
  const c = fakeClient({ ids: allUids });
  c.search = async (query) => {
    assert.equal(query.before, undefined);
    if (query.uid) {
      const maxUid = Number(String(query.uid).split(':')[1]);
      return allUids.filter(u => u <= maxUid);
    }
    return allUids;
  };
  c.fetchAll = async (uids) => uids.map(uid => ({
    uid, size: 500, flags: new Set(),
    internalDate: uid === 20 ? new Date('2025-06-01T00:00:00Z') : new Date('2026-11-01T00:00:00Z'),
    envelope: { subject: `Msg ${uid}`, from: [], to: [], date: new Date('2025-06-01T00:00:00Z'), messageId: `<${uid}@t>` }
  }));

  // Page 1 scans newest 2500 UIDs (2540..41), all newer than before, returns cursor next_before_uid=41
  const p1 = await searchMail(c, { since: '2020-01-01', before: '2026-01-01', limit: 10 });
  assert.equal(p1.messages.length, 0);
  assert.equal(p1.scan_complete, false);
  assert.equal(p1.matches_in_current_range, null);
  assert.equal(p1.scanned_dates_count, MAX_DATE_SCAN);
  assert.equal(p1.next_before_uid, 41);

  // Page 2 resumes at 40..1 and finds UID 20
  const p2 = await searchMail(c, { since: '2020-01-01', before: '2026-01-01', limit: 10, before_uid: p1.next_before_uid, uid_validity: p1.uid_validity });
  assert.deepEqual(p2.messages.map(m => m.uid), [20]);
  assert.equal(p2.scan_complete, true);
  assert.equal(p2.matches_in_current_range, 1);
  assert.equal(p2.next_before_uid, null);
});
