// Unit tests for the pure helpers: `npm test` (node --test). No network, no Humble account needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  extOf, seg, makePublisherRules, flight, downloadObjects, signedUrlMap, planFiles, dedupeFiles,
  structureVerdict, listRequestBody, parseActionResult, redact, SIGN_ACTION_RE, normalizeCookies,
} from '../src/lib.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const pubcfg = JSON.parse(fs.readFileSync(path.join(SRC, 'publishers.json'), 'utf8'));
const { normPublisher, publisherFromBundle } = makePublisherRules(pubcfg);

test('extOf', () => {
  assert.equal(extOf('Book.PDF'), 'pdf');
  assert.equal(extOf('src.tar.gz'), 'tar.gz');
  assert.equal(extOf('README'), '');
});

test('seg makes safe folder names', () => {
  assert.equal(seg('Doctor Who: The Forgotten'), 'Doctor Who - The Forgotten');
  assert.equal(seg('AC/DC \\ "Best" <of>?'), 'AC-DC - Best of');
  assert.equal(seg('...hidden. '), 'hidden');
  assert.equal(seg(''), '_untitled');
  assert.ok(Buffer.byteLength(seg('é'.repeat(200), 150)) <= 150);
});

test('publisher rules', () => {
  assert.deepEqual(publisherFromBundle('Humble Manga Bundle: Fairy Tail presented by Kodansha'), { publisher: 'Kodansha', source: 'bundle-name' });
  assert.deepEqual(publisherFromBundle('Humble Comics Bundle: Best of BOOM!'), { publisher: 'BOOM! Studios', source: 'bundle-map' });
  assert.equal(publisherFromBundle('Humble Book Bundle: Game Developer by Taylor & Francis').publisher, 'Taylor & Francis');
  assert.equal(publisherFromBundle('Humble RPG Book Bundle: Pathfinder Worldscape presented by Paizo and Dynamite').publisher, 'Dynamite Entertainment');
  assert.equal(publisherFromBundle("Skybound's The Walking Dead Bundle presented by Humble Bundle").publisher, 'Image Comics');
  assert.equal(publisherFromBundle('Humble Book Bundle: Example presented by Foo and Bar'), null); // multi-publisher
  assert.equal(publisherFromBundle('Humble Book Bundle: Cosplay'), null);
  assert.equal(normPublisher("O'Reilly Media, Inc."), "O'Reilly");
  assert.equal(normPublisher("O\u2019Reilly Media"), "O'Reilly");
  assert.equal(normPublisher('Apress®'), 'Apress');
  assert.equal(normPublisher('Althea Press,'), 'Callisto Media');
  assert.equal(normPublisher('Acme Press,'), 'Acme Press');
  assert.equal(normPublisher('No Starch Press, Inc.'), 'No Starch Press');
});

test('Python reorganize.py mirrors seg() and publisher rules', () => {
  const samples = ['Doctor Who: The Forgotten', 'AC/DC \\ "Best" <of>?', '...hidden. ', 'é'.repeat(200), '  a   b  '];
  const bundles = ['Humble Manga Bundle: Fairy Tail presented by Kodansha', 'Humble Comics Bundle: Best of BOOM!',
    'Humble Book Bundle: Game Developer by Taylor & Francis', 'Humble Book Bundle: Cosplay', 'X by Paizo and Dynamite',
    'Y by Acme Books, Inc.', 'Z by O\u2019Reilly Media', 'W by Apress®'];
  const py = `import sys,json; sys.path.insert(0, sys.argv[1]); import reorganize as r
d = json.loads(sys.argv[2])
print(json.dumps({'seg': [r.seg(s) for s in d['s']], 'pub': [list(r.publisher_from_bundle(b) or []) or None for b in d['b']]}))`;
  const out = JSON.parse(execFileSync('python3', ['-I', '-c', py, SRC, JSON.stringify({ s: samples, b: bundles })], { cwd: SRC }).toString());
  assert.deepEqual(out.seg, samples.map(s => seg(s)));
  assert.deepEqual(out.pub, bundles.map(b => { const p = publisherFromBundle(b); return p ? [p.publisher, p.source] : null; }));
});

const item = (files) => ({ downloads: [{ platform: 'ebook', downloadStruct: files.map(([web, md5, name]) => ({ name: name || web.split('.').pop().toUpperCase(), url: { web }, md5, fileSize: 10 })) }] });

test('planFiles: pass 1 skips mobi when a better format exists, pass 2 takes only those', () => {
  const o = item([['b.pdf', 'a'], ['b.mobi', 'b'], ['b.epub', 'c']]);
  assert.deepEqual(planFiles(o, 1).map(f => f.filename), ['b.epub', 'b.pdf']);
  assert.deepEqual(planFiles(o, 2).map(f => f.filename), ['b.mobi']);
  assert.deepEqual(planFiles(item([['only.mobi', 'x']]), 1).map(f => f.filename), ['only.mobi']);
  assert.deepEqual(planFiles(item([['only.mobi', 'x']]), 2), []);
});

test('planFiles: a game item contributes only its PDFs', () => {
  const o = { downloads: [{ platform: 'windows', downloadStruct: [{ name: 'Installer', url: { web: 'setup.exe' } }, { name: 'Artbook', url: { web: 'art.pdf' } }] }] };
  assert.deepEqual(planFiles(o, 1).map(f => f.filename), ['art.pdf']);
});

test('dedupeFiles: same file listed twice is downloaded once; same name with other content is staged separately', () => {
  const same = dedupeFiles([{ filename: 'x.pdf', md5: '1' }, { filename: 'x.pdf', md5: '1' }]);
  assert.equal(same.length, 1);
  const diff = dedupeFiles([{ filename: 'x.pdf', md5: '1' }, { filename: 'x.pdf', md5: '2' }]);
  assert.deepEqual(diff.map(f => f.stageName), ['x.pdf', 'x (2).pdf']);
});

test('structureVerdict', () => {
  const pad = b => Buffer.concat([b, Buffer.alloc(68)]).subarray(0, 68);
  const zipHead = pad(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const eocd = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0]);
  assert.equal(structureVerdict(pad(Buffer.from('%PDF-1.7')), Buffer.from('...%%EOF\n'), 'pdf'), true);
  assert.equal(structureVerdict(pad(Buffer.from('<html>')), Buffer.from('</html>'), 'pdf'), false);
  assert.equal(structureVerdict(zipHead, eocd, 'epub'), true);
  assert.equal(structureVerdict(zipHead, Buffer.from('no eocd'), 'cbz'), 'zip');
  assert.equal(structureVerdict(pad(Buffer.from('Rar!\x1a\x07\x00')), Buffer.alloc(10), 'cbr'), true);
  assert.equal(structureVerdict(zipHead, eocd, 'cbr'), true, 'a ZIP named .cbr is fine');
  assert.equal(structureVerdict(pad(Buffer.from('<html>')), Buffer.alloc(10), 'cbr'), false);
  assert.equal(structureVerdict(pad(Buffer.from('<html>')), Buffer.alloc(10), 'epub'), false, 'no zip check needed for an HTML page');
  const mobi = Buffer.alloc(68); mobi.write('BOOKMOBI', 60, 'latin1');
  assert.equal(structureVerdict(mobi, Buffer.alloc(10), 'mobi'), true);
  assert.equal(structureVerdict(Buffer.alloc(0), Buffer.alloc(0), 'pdf'), false);
});

test('flight + downloadObjects + signedUrlMap', () => {
  const obj = { id: '11111111-2222-3333-4444-555555555555', title: 'T', redemptionData: {}, downloads: [{ platform: 'ebook', downloadStruct: [{ name: 'PDF', url: { web: 't.pdf' } }] }],
    signedUrls: { expiresAt: '2030-01-01T00:00:00Z', signedUrls: { ebook: { 't.pdf': 'https://cdn.example/t.pdf?t=SECRET' } } } };
  const payload = '0:' + JSON.stringify({ x: [obj] });
  const html = `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
  const objs = downloadObjects(flight(html));
  assert.equal(objs.size, 1);
  const { map, expiresAt } = signedUrlMap(objs.get(obj.id));
  assert.equal(map.get('t.pdf'), 'https://cdn.example/t.pdf?t=SECRET');
  assert.equal(expiresAt, Date.parse('2030-01-01T00:00:00Z'));
});

test('listRequestBody rewrites paging fields and clears previous state', () => {
  const f = (n, v) => `------b\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
  const body = f('_1_requestId', 3) + f('_1_query', 'abc') + f('_1_cursor', 10) + f('_1_page', 2) + f('_1_limit', 5) + f('_1_hideRevealed', 'true') + f('0', '[{"results":[{"id":"x"}]}]') + '------b--\r\n';
  const out = listRequestBody(body, 1, 1000);
  assert.match(out, /name="_1_page"\r\n\r\n1\r\n/);
  assert.match(out, /name="_1_limit"\r\n\r\n1000\r\n/);
  assert.match(out, /name="_1_cursor"\r\n\r\n1000\r\n/);
  assert.match(out, /name="_1_query"\r\n\r\n\r\n/);
  assert.match(out, /name="_1_hideRevealed"\r\n\r\nfalse\r\n/);
  assert.doesNotMatch(out, /"id":"x"/);
});

test('parseActionResult and redact', () => {
  assert.deepEqual(parseActionResult('0:{"a":1}\n1:{"ok":true}\n'), { ok: true });
  assert.equal(parseActionResult('<html>'), null);
  assert.equal(redact('curl: (22) https://cdn.humble.com/x.pdf?t=abc failed'), 'curl: (22) <url> failed');
  assert.equal(redact('see ?t=abc123'), 'see ?t=<token>');
});

test('SIGN_ACTION_RE finds the signing action id by name in minified JS', () => {
  const js = 'let V=(0,x.createServerReference)("70a194e8e49927e0b185c30831b2da7e0a2696f11f",x.callServer,void 0,x.findSourceMapURL,"getSignedUrlsForEntitlements"),'
    + 'Y=(0,x.createServerReference)("4018271ec05a32e47044672120b14044ab0cfe9a81",x.callServer,void 0,x.findSourceMapURL,"recordDownload");';
  assert.equal(js.match(SIGN_ACTION_RE)[1], '70a194e8e49927e0b185c30831b2da7e0a2696f11f');
  assert.equal('createServerReference)("4018271ec05a32e47044672120b14044ab0cfe9a81",x.callServer,void 0,x.findSourceMapURL,"recordDownload")'.match(SIGN_ACTION_RE), null);
});

test('normalizeCookies accepts Playwright and Cookie-Editor exports', () => {
  const pw = [{ name: 'ory_session_x', value: 'v', domain: '.humblebundle.com', path: '/', expires: 1900000000, secure: true, httpOnly: true, sameSite: 'Lax' }];
  assert.deepEqual(normalizeCookies(pw), pw);
  const ce = [
    { name: 'ory_session_x', value: 'v', domain: 'www.humblebundle.com', path: '/', session: true, secure: true, httpOnly: true, sameSite: 'no_restriction' },
    { name: 'csrf', value: 'c', domain: '.humblebundle.com', path: '/', expirationDate: 1900000000.5, sameSite: 'unspecified' },
    { name: 'other', value: 'o', domain: '.example.com', path: '/' },
  ];
  const out = normalizeCookies(ce);
  assert.equal(out.length, 2);
  assert.equal(out[0].sameSite, 'None'); assert.equal(out[0].expires, undefined);
  assert.equal(out[1].sameSite, 'Lax'); assert.equal(out[1].expires, 1900000000);
  assert.throws(() => normalizeCookies({}));
});
