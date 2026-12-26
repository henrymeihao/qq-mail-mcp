import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { MAX_SOURCE, buildSearch, listMailboxes, searchMail, scanEmailBodies, readMail, readTextAttachment, withClient } from '../src/mail.js';
import { createServer } from '../src/mcp.js';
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
test('SDK publishes exactly five read-only tools; call returns synthetic mail', async () => {
  const server=createServer({},fn=>fn(fakeClient()));
  const client=new Client({name:'test',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  try {
    const list=await client.listTools();
    assert.deepEqual(list.tools.map(t=>t.name).sort(),['list_mailboxes','read_email','read_text_attachment','scan_email_bodies','search_emails']);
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
test('read_text_attachment safely strips HTML attachments and still blocks PDFs', async () => {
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
    '--b2--', ''
  ].join('\r\n'));
  const c = fakeClient({ bytes: htmlMail, size: htmlMail.byteLength });
  const att = await readTextAttachment(c, { ...readArgs, attachment_index: 0 });
  assert.equal(att.converted_from_html, true);
  assert.match(att.text, /2026-12-02 HKD 1,234\.56/);
  assert.doesNotMatch(att.text, /evil|tracker\.invalid|color:red/);
  await assert.rejects(() => readTextAttachment(c, { ...readArgs, attachment_index: 1 }), /plain-text and HTML/);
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
