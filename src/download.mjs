#!/usr/bin/env node
// Humble Bundle ebook downloader.
//
// Auth:     your Humble login cookies, injected into a headless Playwright Firefox.
// Listing:  the library's own "list items" server action (captured on page load, replayed with a big page size).
// Metadata: server-rendered /home/library/{bundle} pages (Next.js RSC flight data: filenames, sizes, md5/sha1).
// Links:    each item is signed via the same server action the site's download buttons use.
// Files:    curl from cdn.humble.com (resumable), checksummed, filed as library/ebooks/<Publisher>/<Title>/<file>.
//
// Usage: node src/download.mjs [--pass 1|2] [--limit N] [--concurrency N] [--bundle <productEntitlementId>]
//                              [--dry-run] [--no-refresh] [--retry-unavailable] [--sign-all]
// Exit codes: 0 done, 3 paused (low disk), 4 stopped on request (_meta/STOP, SIGINT/SIGTERM), 5 login expired/missing, 1 fatal.

import { firefox } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  makePublisherRules, seg, flight, downloadObjects, signedUrlMap, planFiles, structureVerdict,
  listRequestBody, parseActionResult, redact, SIGN_ACTION_RE, normalizeCookies,
} from './lib.mjs';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const APP = path.dirname(SRC);
// DATA_DIR holds library/ and _meta/ (default: ./data next to the code; /data in Docker)
const ROOT = path.resolve(process.env.DATA_DIR || path.join(APP, 'data'));
const META = path.join(ROOT, '_meta');
const LIB = path.join(ROOT, 'library', 'ebooks');
const INCOMING = path.join(LIB, '.incoming');
const COOKIES = process.env.COOKIES_FILE || path.join(META, '.secrets', 'cookies.json');
// COOKIE_SOURCE=file: use COOKIES_FILE as-is (Docker/NAS). firefox: export from the local Firefox profile first.
const COOKIE_SOURCE = process.env.COOKIE_SOURCE || 'file';
const ENTS_FILE = path.join(META, 'all_entitlements.json');
const DONE_LOG = path.join(META, 'downloaded.jsonl');
const UNAVAILABLE_LOG = path.join(META, 'unavailable.jsonl');
const REJECTED_DIR = path.join(META, 'rejected');
const STOP_FILE = path.join(META, 'STOP');
const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';
const MIN_FREE = Number(process.env.MIN_FREE_GB || 20) * 1e9;
const BASE = 'https://www.humblebundle.com';

// ---------- args ----------
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; };
const PASS = Number(opt('pass', process.env.PASS || 1));
const LIMIT = Number(opt('limit', Infinity));
const CONC = Number(opt('concurrency', process.env.CONCURRENCY || 4));
const ONLY_BUNDLE = opt('bundle', null);
const DRY = args.includes('--dry-run');
const REFRESH = !args.includes('--no-refresh');
const RETRY_UNAVAILABLE = args.includes('--retry-unavailable');
const SIGN_ALL = args.includes('--sign-all'); // ignore links already embedded in pages (exercises the signing path)
if (![1, 2].includes(PASS)) { console.error('--pass must be 1 or 2'); process.exit(1); }

// ---------- logging ----------
fs.mkdirSync(META, { recursive: true });
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const logFile = fs.createWriteStream(path.join(META, 'download.log'), { flags: 'a' });
const log = (...a) => { const line = `[${ts()}] ${a.join(' ')}`; console.log(line); logFile.write(line + '\n'); };
const MB = n => (n / 1e6).toFixed(1) + ' MB';
const GB = n => (n / 1e9).toFixed(2) + ' GB';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- publisher detection ----------
const { normPublisher, publisherFromBundle } = makePublisherRules(JSON.parse(fs.readFileSync(path.join(SRC, 'publishers.json'), 'utf8')));
function publisherFromFile(file) {
  try {
    const out = execFileSync('python3', ['-I', path.join(SRC, 'file_publisher.py'), file], { cwd: SRC, timeout: 60000 }).toString();
    const p = JSON.parse(out).publisher;
    return p ? normPublisher(p) : null;
  } catch { return null; }
}

// ---------- state ----------
fs.mkdirSync(INCOMING, { recursive: true });
const doneByMd5 = new Map();   // humble md5 (or own md5) -> {path, publisher, ...}
const doneKeys = new Set();    // `${entitlement}|${filename}`
const recentEnts = []; // entitlements that downloaded fine: good pages for rediscovering the signing action
const remember = r => { if (!recentEnts.includes(r.entitlement)) { recentEnts.push(r.entitlement); if (recentEnts.length > 5) recentEnts.shift(); } doneKeys.add(`${r.entitlement}|${r.filename}`); const k = r.humbleMd5 || r.md5; if (k && !doneByMd5.has(k) && fs.existsSync(path.join(ROOT, r.path))) doneByMd5.set(k, { path: r.path, publisher: r.publisher, publisherSource: r.publisherSource, md5: r.md5, sha1: r.sha1, checksum: r.checksum }); };
if (fs.existsSync(DONE_LOG)) for (const line of fs.readFileSync(DONE_LOG, 'utf8').split('\n')) if (line.trim()) remember(JSON.parse(line));
const record = r => { fs.appendFileSync(DONE_LOG, JSON.stringify({ ts: new Date().toISOString(), ...r }) + '\n'); remember(r); };
// Files Humble won't serve (no signed link) or that are consistently broken: skipped on later runs unless --retry-unavailable.
const unavailableKeys = new Set();
if (!RETRY_UNAVAILABLE && fs.existsSync(UNAVAILABLE_LOG)) for (const line of fs.readFileSync(UNAVAILABLE_LOG, 'utf8').split('\n')) if (line.trim()) { const r = JSON.parse(line); unavailableKeys.add(`${r.entitlement}|${r.filename}`); }
const markUnavailable = r => { fs.appendFileSync(UNAVAILABLE_LOG, JSON.stringify({ ts: new Date().toISOString(), ...r }) + '\n'); unavailableKeys.add(`${r.entitlement}|${r.filename}`); };

let ents = new Map(), bundles = [];
function loadEntitlements() {
  ents = new Map(JSON.parse(fs.readFileSync(ENTS_FILE, 'utf8')).map(e => [e.id, e]));
  bundles = [...new Set([...ents.values()].filter(e => e.type === 'download_drm_free').map(e => e.productEntitlementId).filter(Boolean))];
  if (ONLY_BUNDLE) bundles = bundles.filter(b => b === ONLY_BUNDLE);
}

// ---------- disk guard ----------
const reserved = new Map(); // key -> bytes still to be written
function diskWouldExceed(extra) {
  const st = fs.statfsSync(LIB);
  const used = (st.blocks - st.bfree) * st.bsize, avail = st.bavail * st.bsize;
  const pending = [...reserved.values()].reduce((a, b) => a + b, 0);
  return { exceed: avail - pending - extra < MIN_FREE, pct: ((used / (used + avail)) * 100).toFixed(1) };
}

// ---------- browser ----------
class AuthError extends Error { }
function loadCookies() {
  if (COOKIE_SOURCE === 'firefox') execFileSync('python3', ['-I', path.join(APP, 'tools', 'export_cookies.py'), COOKIES], { cwd: SRC, stdio: ['ignore', 'pipe', 'inherit'] });
  if (!fs.existsSync(COOKIES)) throw new AuthError(`cookie file missing: ${COOKIES}`);
  let c;
  try { c = normalizeCookies(JSON.parse(fs.readFileSync(COOKIES, 'utf8'))); } catch (e) { throw new AuthError(`cannot read ${COOKIES}: ${e.message}`); }
  if (!c.some(x => x.name.startsWith('ory_session'))) throw new AuthError(`no ory_session cookie in ${COOKIES} (log in to humblebundle.com, then export again)`);
  return c;
}
let browser, ctx, page, listCapture = null;
async function openBrowser() {
  // Playwright's default signal handlers close the browser and exit immediately; we handle signals ourselves.
  browser = await firefox.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  ctx = await browser.newContext({ userAgent: UA });
  await ctx.addCookies(loadCookies());
  page = await ctx.newPage();
  // The library page lists items through a server action on load; remember that request so we can replay it.
  page.on('request', r => {
    if (listCapture || r.method() !== 'POST' || !r.headers()['next-action']) return;
    const body = r.postData() || '';
    if (body.includes('name="_1_limit"')) listCapture = { url: r.url(), action: r.headers()['next-action'], tree: r.headers()['next-router-state-tree'], contentType: r.headers()['content-type'], body };
  });
  await page.goto(BASE + '/home/library', { waitUntil: 'networkidle', timeout: 90000 }).catch(e => { if (!/Timeout/.test(e.message)) throw e; });
  if (!/\/home\/library/.test(page.url())) throw new AuthError('Not logged in (redirected to ' + redact(page.url()) + '). Refresh cookies.json and retry.');
}

// Fetch the full list of library items into _meta/all_entitlements.json.
async function refreshLibraryList() {
  for (let i = 0; i < 20 && !listCapture; i++) await sleep(500);
  if (!listCapture) throw new Error('library list request not seen on page load');
  const getPage = async (pg, limit) => {
    const body = listRequestBody(listCapture.body, pg, limit);
    const r = await page.evaluate(async ({ c, body }) => {
      const r = await fetch(c.url, { method: 'POST', headers: { accept: 'text/x-component', 'next-action': c.action, 'next-router-state-tree': c.tree, 'content-type': c.contentType }, body });
      return { s: r.status, t: await r.text() };
    }, { c: listCapture, body });
    const j = parseActionResult(r.t);
    if (r.s !== 200 || !j?.success || !Array.isArray(j.results)) throw new Error(`library list page ${pg}: HTTP ${r.s}`);
    return j;
  };
  const LIM = 1000, all = [];
  const first = await getPage(1, LIM);
  const pages = Math.ceil(first.pagination.totalDocs / LIM);
  all.push(...first.results);
  for (let pg = 2; pg <= pages; pg++) { all.push(...(await getPage(pg, LIM)).results); await sleep(300); }
  const uniq = [...new Map(all.map(e => [e.id, e])).values()];
  if (uniq.length < first.pagination.totalDocs * 0.98) throw new Error(`library list incomplete: got ${uniq.length} of ${first.pagination.totalDocs}`);
  fs.writeFileSync(ENTS_FILE + '.tmp', JSON.stringify(uniq));
  fs.renameSync(ENTS_FILE + '.tmp', ENTS_FILE);
  log(`library list refreshed: ${uniq.length} items (${uniq.filter(e => e.type === 'download_drm_free').length} DRM-free downloads)`);
}

async function fetchBundle(peId, attempt = 0) {
  try {
    const r = await page.evaluate(async u => { const r = await fetch(u, { credentials: 'include' }); return { s: r.status, url: r.url, t: await r.text() }; }, '/home/library/' + peId);
    if (r.s === 200 && !r.url.includes('/home/library/')) throw new AuthError(`redirected to ${redact(r.url)} (login expired?)`);
    if (r.s !== 200 || !r.t.includes('self.__next_f')) throw new Error(`bundle page HTTP ${r.s}`);
    return downloadObjects(flight(r.t));
  } catch (e) {
    if (attempt >= 3) throw e;
    log('  bundle fetch failed, retrying:', redact(e.message));
    if (attempt === 1) await ctx.addCookies(loadCookies());
    await sleep(5000 * (attempt + 1));
    return fetchBundle(peId, attempt + 1);
  }
}

// ---------- job queue ----------
const jobs = [];
let fatalErr = null, bundleIdx = 0, fetching = null, queuedEnts = 0, stop = false, paused = false, stopRequested = false, signingBroken = false, authLost = false;
const stats = { files: 0, bytes: 0, linked: 0, skipped: 0, failed: 0, ents: 0, unavailable: 0 };
const failures = []; // {title, filename, reason}
const fail = (title, filename, reason) => { stats.failed++; failures.push({ title, filename, reason: redact(reason) }); };
const t0 = Date.now();

async function loadBundle(peId) {
  const objs = await fetchBundle(peId);
  for (const [id, o] of objs) {
    const e = ents.get(id); if (!e || e.type !== 'download_drm_free') continue;
    const files = planFiles(o, PASS).filter(f => !doneKeys.has(`${id}|${f.filename}`) && !unavailableKeys.has(`${id}|${f.filename}`));
    if (!files.length) continue;
    if (queuedEnts >= LIMIT) return;
    const { map, expiresAt } = signedUrlMap(o);
    for (const f of files) f.url = SIGN_ALL ? undefined : map.get(f.filename);
    jobs.push({ id, peId, title: e.title, bundle: e.subTitle, files, expiresAt });
    queuedEnts++;
  }
  await sleep(300);
}
async function nextJob() {
  for (;;) {
    if (!stop && fs.existsSync(STOP_FILE)) { log('STOP file found: finishing current items, starting no new ones'); stop = stopRequested = true; }
    if (stop) return null;
    if (jobs.length) return jobs.shift();
    if (bundleIdx >= bundles.length || queuedEnts >= LIMIT) return null;
    if (!fetching) fetching = loadBundle(bundles[bundleIdx++]).finally(() => { fetching = null; });
    await fetching;
  }
}

// ---------- signing ----------
// Signed links only appear after an item is signed, via the site's "getSignedUrlsForEntitlements" server action.
// Its id can change when Humble redeploys; then we look it up again by name in the site's JavaScript.
let SIGN_ACTION = process.env.SIGN_ACTION || '70a194e8e49927e0b185c30831b2da7e0a2696f11f';
let discovering = null, lastDiscovery = 0, lastSignedOk = null, signFailStreak = 0;
// The site's JavaScript registers each server action by name: createServerReference("<id>", ..., "getSignedUrlsForEntitlements").
async function discoverFrom(entId) {
  const p = await ctx.newPage();
  try {
    await p.route('**/cdn.humble.com/**', r => r.abort());
    let found = null;
    p.on('response', async r => {
      if (found || !/\.js(\?|$)/.test(r.url())) return;
      try { const m = (await r.text()).match(SIGN_ACTION_RE); if (m) found = m[1]; } catch { }
    });
    await p.goto(BASE + '/home/library/content/' + entId, { waitUntil: 'networkidle', timeout: 90000 }).catch(() => { });
    for (let i = 0; i < 20 && !found; i++) await sleep(500);
    return found;
  } catch { return null; } finally { await p.close().catch(() => { }); }
}
function rediscoverSignAction(entId) {
  if (discovering) return discovering;                              // concurrent workers share one rediscovery
  if (Date.now() - lastDiscovery < 60e3) return Promise.resolve();  // one just ran
  discovering = (async () => {
    try {
      // The failing item's own page may be broken too, so also try items that signed/downloaded fine.
      const candidates = [...new Set([entId, lastSignedOk, ...recentEnts.slice().reverse()].filter(Boolean))].slice(0, 4);
      for (const id of candidates) {
        const found = await discoverFrom(id);
        if (!found) continue;
        if (found === SIGN_ACTION) log('  signing action id unchanged; treating the rejection as transient');
        else { log('  discovered new signing action id', found); SIGN_ACTION = found; }
        return;
      }
      log(`  could not rediscover the signing action (tried ${candidates.length} item page(s))`);
    } finally { lastDiscovery = Date.now(); discovering = null; }
  })();
  return discovering;
}
const SIGN_BACKOFF = [5, 15, 30, 60]; // seconds
async function signEntitlement(job, attempt = 0) {
  const r = await page.evaluate(async ({ id, action }) => {
    const r = await fetch('/home/library/content/' + id, { method: 'POST', headers: { accept: 'text/x-component', 'next-action': action, 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify([[id]]) });
    return { s: r.status, url: r.url, t: await r.text() };
  }, { id: job.id, action: SIGN_ACTION });
  if (r.url && !new URL(r.url).pathname.startsWith('/home/library')) throw new AuthError(`signing redirected to ${redact(r.url)} (login expired?)`);
  const j = parseActionResult(r.t);
  if (j?.ok && j.data?.signedUrls) {
    const { map, expiresAt } = signedUrlMap({ signedUrls: { signedUrls: j.data.signedUrls, expiresAt: j.data.expiresAt } });
    for (const f of job.files) f.url = map.get(f.filename) || f.url;
    job.expiresAt = j.data.expiresAt ? expiresAt : Date.now() + 50 * 60e3;
    lastSignedOk = job.id; signFailStreak = 0;
    return;
  }
  const snippet = redact(r.t.slice(0, 100).replace(/\s+/g, ' '));
  if (attempt >= SIGN_BACKOFF.length) throw new SigningError(`signing failed: HTTP ${r.s} ${snippet}`);
  log(`  signing rejected (HTTP ${r.s}${snippet ? ': ' + snippet : ', empty body'}) for ${job.title}; attempt ${attempt + 1}`);
  // A stale action id (Humble redeployed) answers 404/409 "Server Action unavailable/not found", or an HTML page.
  // Throttling, 5xx and empty replies just need a pause; attempt 3 tries a rediscovery anyway as a fallback.
  if (r.s === 404 || r.s === 409 || /server action|<!doctype|<html/i.test(r.t.slice(0, 500)) || attempt === 2) await rediscoverSignAction(job.id);
  else if (r.s === 401 || r.s === 403) await ctx.addCookies(loadCookies());
  await sleep(SIGN_BACKOFF[attempt] * 1000);
  return signEntitlement(job, attempt + 1);
}

// ---------- download ----------
class Expired extends Error { }
class Unavailable extends Error { }
class SigningError extends Error { } // signing already retried with back-off + rediscovery; don't retry it again per file
// curl is ~10x faster than Node fetch against this CDN. -C - resumes a .part file.
function curlTo(url, part) {
  return new Promise((resolve, reject) => {
    const before = (() => { try { return fs.statSync(part).size; } catch { return 0; } })();
    const c = spawn('curl', ['--fail', '-sS', '-L', '-C', '-', '--speed-limit', '1024', '--speed-time', '90',
      '--connect-timeout', '30', '-o', part, '-w', '%{http_code}', url], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d);
    c.on('close', code => {
      const after = (() => { try { return fs.statSync(part).size; } catch { return 0; } })();
      stats.bytes += Math.max(0, after - before);
      const http = Number(out.trim().slice(-3));
      if (code === 0) return resolve();
      if (http === 416) return resolve(); // .part already complete
      if ([401, 403, 410].includes(http)) return reject(new Expired(`HTTP ${http}`));
      reject(new Error(`curl exit ${code} http ${http || '-'} ${redact(err.trim().split('\n').pop() || '')}`));
    });
  });
}
async function hashFile(p) {
  const m = crypto.createHash('md5'), s = crypto.createHash('sha1');
  await pipeline(fs.createReadStream(p), new Transform({ transform(ch, _e, cb) { m.update(ch); s.update(ch); cb(); } }));
  return { md5: m.digest('hex'), sha1: s.digest('hex') };
}
// Used when Humble's listed md5 doesn't match (usually: the publisher re-uploaded the file).
function structureOk(p, ext) {
  const fd = fs.openSync(p, 'r');
  let v;
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const head = Buffer.alloc(Math.min(68, size)); fs.readSync(fd, head, 0, head.length, 0);
    const tailLen = Math.min(4096, size); const tail = Buffer.alloc(tailLen); fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    v = structureVerdict(head, tail, ext);
  } finally { fs.closeSync(fd); }
  return v === 'zip' ? zipOk(p) : v;
}
function zipOk(p) { // full check for zips with long trailing comments / zip64
  try { execFileSync('python3', ['-I', '-c', 'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).namelist()', p], { cwd: SRC, timeout: 120000, stdio: 'ignore' }); return true; } catch { return false; }
}
const inflight = new Map(); // humble md5 -> promise
async function getFile(job, f, stageDir) {
  const staged = path.join(stageDir, f.stageName || f.filename);
  const finish = async p => {
    const h = await hashFile(p);
    const match = !f.md5 || h.md5 === f.md5;
    if (!match && !structureOk(p, f.ext)) return { broken: true, ...h };
    return { staged: p, ...h, checksum: f.md5 ? (match ? 'matches-humble' : 'differs-from-humble') : 'no-humble-checksum' };
  };
  if (fs.existsSync(staged)) { const r = await finish(staged); if (!r.broken) return r; fs.unlinkSync(staged); }
  const part = staged + '.part';
  let noUrl = 0, lastBrokenMd5 = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (!f.url || Date.now() > job.expiresAt - 10 * 60e3) await signEntitlement(job);
      if (!f.url) { if (++noUrl >= 2) throw new Unavailable('Humble returned no download link for this file'); throw new Error('no signed URL for ' + f.filename); }
      await curlTo(f.url, part);
      const r = await finish(part);
      if (r.broken) {
        if (r.md5 === lastBrokenMd5) { // same bytes twice: retrying won't help; keep a copy to inspect
          fs.mkdirSync(REJECTED_DIR, { recursive: true });
          fs.renameSync(part, path.join(REJECTED_DIR, `${job.id}-${f.stageName || f.filename}`));
          throw new Unavailable(`downloaded twice with identical md5 ${r.md5} that differs from Humble's and fails the ${f.ext} check; kept in _meta/rejected/`);
        }
        lastBrokenMd5 = r.md5; fs.unlinkSync(part);
        throw new Error('checksum differs from Humble AND file structure looks broken');
      }
      fs.renameSync(part, staged);
      if (r.checksum === 'differs-from-humble') log(`  ! ${f.filename}: checksum differs from Humble's listing (file structure OK; likely re-uploaded by publisher)`);
      return { ...r, staged };
    } catch (e) {
      if (e instanceof Unavailable || e instanceof SigningError || e instanceof AuthError) throw e;
      if (e instanceof Expired) { log(`  URL expired for ${f.filename}; refreshing`); job.expiresAt = 0; continue; }
      log(`  retry ${attempt + 1}/5 ${f.filename}: ${redact(e.message)}`);
      await sleep(5000 * (attempt + 1));
    }
  }
  throw new Error('gave up on ' + f.filename);
}

function uniqueTarget(dir, filename, humbleMd5, realMd5) {
  let target = path.join(dir, filename);
  if (!fs.existsSync(target)) return { target, exists: false };
  const prior = [...doneByMd5.entries()].find(([, v]) => path.join(ROOT, v.path) === target);
  if (prior && (prior[0] === humbleMd5 || (realMd5 && prior[1].md5 === realMd5))) return { target, exists: true };
  const ext = path.extname(filename), base = filename.slice(0, -ext.length || undefined);
  for (let n = 2; ; n++) { target = path.join(dir, `${base} (${n})${ext}`); if (!fs.existsSync(target)) return { target, exists: false }; }
}

async function processJob(job) {
  const stageDir = path.join(INCOMING, job.id);
  fs.mkdirSync(stageDir, { recursive: true });
  const got = []; // {f, staged|null, dupOf|null}
  for (const f of job.files) {
    const other = f.md5 && inflight.has(f.md5) ? await inflight.get(f.md5).catch(() => null) : null;
    const prior = f.md5 && doneByMd5.get(f.md5);
    if (prior) { got.push({ f, dupOf: prior }); continue; }
    if (other?.staged && fs.existsSync(other.staged)) { // another worker has the same file staged but not filed yet: share it
      const staged = path.join(stageDir, f.stageName || f.filename);
      try {
        for (const x of [staged, staged + '.part']) fs.rmSync(x, { force: true });
        fs.linkSync(other.staged, staged); got.push({ f, staged, res: { ...other, staged } });
        log(`  = ${f.ext.padEnd(4)} same file another worker just downloaded  ${job.title}`); continue;
      } catch { }
    }
    const need = Math.max(0, f.size - ((() => { try { return fs.statSync(path.join(stageDir, (f.stageName || f.filename) + '.part')).size; } catch { return 0; } })()));
    const d = diskWouldExceed(need);
    if (d.exceed) { if (!paused) log(`PAUSE: free space would drop below ${MIN_FREE / 1e9} GB (disk ${d.pct}% used). Stopping new downloads.`); paused = stop = true; return; }
    const key = job.id + '|' + f.filename;
    reserved.set(key, need);
    const t1 = Date.now();
    const p = getFile(job, f, stageDir);
    if (f.md5) inflight.set(f.md5, p);
    try {
      const res = await p;
      got.push({ f, staged: res.staged, res });
      log(`  ✓ ${f.ext.padEnd(4)} ${MB(f.size).padStart(10)} ${(f.size / 1e6 / Math.max(1, (Date.now() - t1) / 1000)).toFixed(1).padStart(6)} MB/s  ${job.title}`);
    } catch (e) {
      if (e instanceof AuthError) {
        if (!authLost) log(`LOGIN LOST: ${redact(e.message)}; finishing current items, then waiting for fresh cookies`);
        authLost = stop = true; break;
      }
      if (e instanceof SigningError && ++signFailStreak >= 5 && !signingBroken) {
        signingBroken = stop = true;
        log('STOPPING: signing failed for 5 items in a row even after rediscovery; Humble has probably changed its site. Failed items are retried on the next run.');
      }
      if (e instanceof Unavailable) { stats.unavailable++; markUnavailable({ entitlement: job.id, title: job.title, bundle: job.bundle, filename: f.filename, reason: e.message }); }
      fail(job.title, f.filename, e.message);
      log(`  ✗ FAILED ${f.filename} (${job.title}): ${redact(e.message)}`);
      if (e instanceof SigningError) break; // signing is per item: its other files would fail the same way (they're retried next run)
    } finally { reserved.delete(key); if (f.md5 && inflight.get(f.md5) === p) inflight.delete(f.md5); }
  }
  if (!got.length) { try { fs.rmdirSync(stageDir); } catch { } return; }
  // publisher: bundle name/map -> file metadata -> previously recorded for same md5 -> bundle name
  let pub = publisherFromBundle(job.bundle);
  if (!pub) for (const g of got) {
    if (g.staged && /\.(epub|cbz)$/i.test(g.staged)) { const p = publisherFromFile(g.staged); if (p) { pub = { publisher: p, source: 'file-metadata' }; break; } }
    if (g.dupOf?.publisher && !['unknown', 'bundle-fallback'].includes(g.dupOf.publisherSource)) { pub = { publisher: g.dupOf.publisher, source: g.dupOf.publisherSource }; break; }
  }
  if (!pub) pub = job.bundle ? { publisher: job.bundle, source: 'bundle-fallback' } : { publisher: '_Unknown Publisher', source: 'unknown' };
  const dir = path.join(LIB, seg(pub.publisher, 120), seg(job.title, 150));
  fs.mkdirSync(dir, { recursive: true });
  for (const g of got) {
    const { f } = g;
    const filed = g.staged && f.md5 && doneByMd5.get(f.md5);
    if (filed && fs.existsSync(path.join(ROOT, filed.path))) { fs.unlinkSync(g.staged); g.staged = null; g.res = null; g.dupOf = filed; }
    const { target, exists } = uniqueTarget(dir, seg(f.filename, 200), f.md5, g.res?.md5 || g.dupOf?.md5);
    const rel = path.relative(ROOT, target);
    const h = g.res || g.dupOf;
    const base = { entitlement: job.id, title: job.title, bundle: job.bundle, publisher: pub.publisher, publisherSource: pub.source, format: f.format, ext: f.ext, filename: f.filename,
      size: g.staged ? fs.statSync(g.staged).size : fs.statSync(path.join(ROOT, g.dupOf.path)).size, md5: h.md5, sha1: h.sha1, humbleMd5: f.md5, humbleSha1: f.sha1, humbleSize: f.size, checksum: h.checksum, path: rel };
    if (g.staged) {
      if (exists) fs.unlinkSync(g.staged); else fs.renameSync(g.staged, target);
      record({ ...base, how: exists ? 'exists' : 'download' }); stats.files++;
    } else {
      const src = path.join(ROOT, g.dupOf.path);
      if (exists || path.resolve(src) === path.resolve(target)) { record({ ...base, path: g.dupOf.path, how: 'duplicate' }); stats.skipped++; }
      else { fs.linkSync(src, target); record({ ...base, how: 'hardlink', linkedFrom: g.dupOf.path }); stats.linked++; }
    }
  }
  try { fs.rmdirSync(stageDir); } catch { }
  stats.ents++;
}

async function worker(n) {
  for (;;) {
    let job;
    try { job = await nextJob(); } // a failed bundle-page fetch (e.g. login expired): let other workers finish their files, then report it
    catch (e) { fatalErr ??= e; stop = true; return; }
    if (!job) return;
    log(`[${n}] ${job.title}  (${job.files.map(f => f.ext).join(',')})  — ${job.bundle}`);
    if (DRY) { stats.ents++; continue; }
    try { await processJob(job); } catch (e) { fail(job.title, '-', e.message); log(`  ✗ job error ${job.title}: ${redact(e.stack || e.message)}`); }
  }
}

function removeEmptyIncoming() {
  for (const d of fs.readdirSync(INCOMING)) { try { fs.rmdirSync(path.join(INCOMING, d)); } catch { } } // only empty dirs go
}

// ---------- main ----------
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (stopRequested) process.exit(130); log(`${sig}: finishing current items then stopping (send again to abort now)`); stop = stopRequested = true; });
log(`=== start pass ${PASS} limit=${LIMIT} concurrency=${CONC} alreadyDone=${doneKeys.size}${DRY ? ' DRY RUN' : ''}`);
let code = 0, ticker;
try {
  await openBrowser();
  if (REFRESH) {
    try { await refreshLibraryList(); }
    catch (e) { if (!fs.existsSync(ENTS_FILE)) throw e; log(`  could not refresh the library list (${redact(e.message)}); using the saved one`); }
  }
  if (!fs.existsSync(ENTS_FILE)) throw new Error(`${ENTS_FILE} missing (run without --no-refresh)`);
  loadEntitlements();
  log(`${bundles.length} bundles/purchases with DRM-free downloads`);
  ticker = setInterval(() => { const s = (Date.now() - t0) / 1000; log(`-- progress: ${stats.ents} items, ${stats.files} files, ${GB(stats.bytes)} in ${(s / 60).toFixed(0)} min (${(stats.bytes / 1e6 / s).toFixed(1)} MB/s), bundle ${bundleIdx}/${bundles.length}, disk ${diskWouldExceed(0).pct}%`); }, 5 * 60e3);
  await Promise.all(Array.from({ length: CONC }, (_, i) => worker(i + 1)));
  if (fatalErr) throw fatalErr;
  code = authLost ? 5 : signingBroken ? 1 : paused ? 3 : stopRequested ? 4 : 0;
} catch (e) { log('FATAL', redact(e.stack || e.message)); code = e instanceof AuthError ? 5 : 1; }
finally { clearInterval(ticker); await browser?.close().catch(() => { }); }
removeEmptyIncoming();
const outcome = { 0: 'complete', 1: signingBroken ? 'error: download links could not be signed' : 'error', 3: 'paused: low disk space', 4: 'stopped on request', 5: 'login expired or missing' }[code];
log(`=== end (${outcome}): ${stats.ents} items, ${stats.files} files downloaded (${GB(stats.bytes)}), ${stats.linked} hardlinked dups, ${stats.skipped} already-present dups, ${stats.failed} failures`);
for (const f of failures) log(`  failed: ${f.title} — ${f.filename}: ${f.reason}`);
if (stats.unavailable) log(`  ${stats.unavailable} file(s) recorded in _meta/unavailable.jsonl; later runs skip them (use --retry-unavailable to try again)`);
fs.writeFileSync(path.join(META, 'last_run.json'), JSON.stringify({ pass: PASS, startedAt: new Date(t0).toISOString(), endedAt: new Date().toISOString(), exitCode: code, outcome, dryRun: DRY, stats, failures }, null, 2));
logFile.end(); process.exitCode = code;
