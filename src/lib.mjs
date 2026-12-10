// Pure helpers shared by the downloader and the tests (no network, no global state).
import path from 'node:path';

export const DOC = new Set(['pdf', 'epub', 'cbz', 'cbr']);   // "real" ebook/comic formats
export const LEGACY = new Set(['mobi', 'prc']);             // only fetched when an item has no DOC format (or in pass 2)

export const extOf = fn => {
  const b = String(fn).toLowerCase();
  for (const m of ['tar.gz', 'tar.bz2', 'tar.xz']) if (b.endsWith('.' + m)) return m;
  return b.includes('.') ? b.split('.').pop() : '';
};

// Make a string safe as one path segment (Linux/SMB/Windows), capped in UTF-8 bytes.
export function seg(s, maxBytes = 150) {
  s = String(s || '').normalize('NFC')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s*:\s*/g, ' - ')
    .replace(/[\/\\]/g, '-')
    .replace(/[*?"<>|]/g, '')
    .replace(/\s+/g, ' ').trim()
    .replace(/^[.\s-]+|[.\s]+$/g, '');
  while (Buffer.byteLength(s) > maxBytes) s = s.slice(0, -1);
  return s.trim() || '_untitled';
}

// ---------- publisher naming ----------
export function makePublisherRules(cfg) {
  const aliases = cfg.aliases || {}, bundles = cfg.bundles || {};
  function normPublisher(p) {
    if (!p) return null;
    let s = p.replace(/[\u2018\u2019]/g, "'").replace(/[®™]/g, '').replace(/\s+/g, ' ').replace(/[,\s]+$/, '').trim();
    if (aliases[s.toLowerCase()]) return aliases[s.toLowerCase()];
    for (let i = 0; i < 3; i++) s = s.replace(/[,\s]+(inc\.?|llc\.?|ltd\.?|limited|co\.,? ltd\.?|corp\.?|corporation|gmbh|s\.a\.)$/i, '').trim();
    return aliases[s.toLowerCase()] || s || null;
  }
  function publisherFromBundle(bundle) {
    if (!bundle) return null;
    if (bundles[bundle]) return { publisher: bundles[bundle], source: 'bundle-map' };
    const m = bundle.match(/\s(?:presented\s+)?by\s+(.+)$/i);
    if (!m) return null;
    const p = m[1].trim();
    if (/&|,|\band\b/i.test(p) && !aliases[p.toLowerCase()]) return null; // multi-publisher bundle
    return { publisher: normPublisher(p), source: 'bundle-name' };
  }
  return { normPublisher, publisherFromBundle };
}

// ---------- Next.js RSC "flight" data embedded in server-rendered pages ----------
export function flight(html) {
  let out = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) out += JSON.parse('"' + m[1] + '"');
  return out;
}
export function extractObj(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { if (--depth === 0) return s.slice(start, i + 1); }
  }
  return null;
}
// entitlement id -> entitlement object that carries downloads[].downloadStruct
export function downloadObjects(s) {
  const res = new Map();
  for (const m of s.matchAll(/\{"id":"[0-9a-f-]{36}","title":/g)) {
    const t = extractObj(s, m.index);
    if (!t || !t.includes('downloadStruct')) continue;
    try { const o = JSON.parse(t); if ('redemptionData' in o && Array.isArray(o.downloads)) res.set(o.id, o); } catch { }
  }
  return res;
}
export function signedUrlMap(o) {
  const map = new Map();
  const walk = v => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (typeof x === 'string' && x.startsWith('https://')) map.set(k, x); else walk(x); } };
  walk(o.signedUrls?.signedUrls);
  return { map, expiresAt: o.signedUrls?.expiresAt ? Date.parse(o.signedUrls.expiresAt) : Date.now() + 3600e3 };
}

// ---------- which files of an entitlement to download ----------
// pass 1: pdf/epub/cbz/cbr/zip (+ mobi/prc only when the item has no pdf/epub/cbz/cbr)
// pass 2: the mobi/prc copies skipped in pass 1
export function planFiles(o, pass = 1) {
  const files = [];
  for (const d of o.downloads || []) for (const x of d.downloadStruct || []) {
    const fn = x.url?.web; if (!fn) continue;
    const ext = extOf(fn);
    if (d.platform === 'ebook' || ext === 'pdf') files.push({ filename: path.basename(fn), ext, format: x.name, md5: x.md5, sha1: x.sha1, size: x.fileSize || 0, platform: d.platform });
  }
  const hasDoc = files.some(f => DOC.has(f.ext));
  const sel = files.filter(f => pass === 2 ? (LEGACY.has(f.ext) && hasDoc) : !(LEGACY.has(f.ext) && hasDoc));
  const rank = f => f.ext === 'epub' ? 0 : f.ext === 'cbz' ? 1 : 2; // metadata-bearing first (publisher detection)
  return dedupeFiles(sel.sort((a, b) => rank(a) - rank(b)));
}
// Humble sometimes lists the same file twice in one item. Drop exact repeats; give a different file
// that shares a filename its own staging name so the two never overwrite each other.
export function dedupeFiles(files) {
  const out = [], seen = new Set(), names = new Set();
  for (const f of files) {
    const key = f.filename + '|' + (f.md5 || f.size);
    if (seen.has(key)) continue;
    seen.add(key);
    let stage = f.filename;
    if (names.has(stage)) { const e = path.extname(stage), b = stage.slice(0, -e.length || undefined); for (let n = 2; names.has(stage); n++) stage = `${b} (${n})${e}`; }
    names.add(stage);
    out.push({ ...f, stageName: stage });
  }
  return out;
}

// ---------- file sanity checks (used when Humble's listed md5 doesn't match) ----------
const isZipHead = h => h.length >= 4 && h[0] === 0x50 && h[1] === 0x4b && (h[2] === 0x03 || h[2] === 0x05) && (h[3] === 0x04 || h[3] === 0x06);
// head: first 68 bytes; tail: last 4 KB. Returns true/false, or 'zip' when a full zip check is needed.
export function structureVerdict(head, tail, ext) {
  if (!head.length) return false;
  const eocd = tail.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])); // zip end-of-central-directory
  if (ext === 'pdf') return head.subarray(0, 5).toString('latin1') === '%PDF-' && tail.includes('%%EOF');
  if (['epub', 'cbz', 'zip'].includes(ext)) return isZipHead(head) ? (eocd || 'zip') : false; // e.g. an HTML error page
  // .cbr is usually RAR, but many publishers ship a ZIP of images under a .cbr name
  if (ext === 'cbr') return head.subarray(0, 4).toString('latin1') === 'Rar!' || (isZipHead(head) ? (eocd || 'zip') : false);
  if (ext === 'mobi' || ext === 'prc') { const t = head.subarray(60, 68).toString('latin1'); return t === 'BOOKMOBI' || t === 'TEXtREAd'; }
  return true;
}

// ---------- library list (server action replay) ----------
// Rewrite fields of a captured multipart list request to fetch `page` with `limit` items per page.
export function listRequestBody(captured, page, limit) {
  const set = (body, name, value) => body.replace(new RegExp(`(name="${name}"\\r\\n\\r\\n)[^\\r]*`), `$1${value}`);
  let b = captured;
  b = set(b, '0', '[{"results":[],"pagination":{"page":1,"totalPages":1,"totalDocs":0},"success":true},"$K1"]');
  b = set(b, '_1_page', page);
  b = set(b, '_1_limit', limit);
  b = set(b, '_1_cursor', page * limit); // matches what the site itself sends (page 2, limit 5 -> cursor 10)
  b = set(b, '_1_query', '');
  b = set(b, '_1_hideRevealed', 'false');
  b = set(b, '_1_hideExpired', 'false');
  return b;
}
// Finds the signing action's id in the site's JavaScript bundles.
export const SIGN_ACTION_RE = /createServerReference\)?\(\s*"([0-9a-f]{40,44})"[^)]{0,200}?"getSignedUrlsForEntitlements"/;
export function parseActionResult(text) {
  const line = String(text).split('\n').find(l => l.startsWith('1:'));
  if (!line) return null;
  try { return JSON.parse(line.slice(2)); } catch { return null; }
}

// Accept Playwright cookie JSON (tools/export_cookies.py) or a browser-extension export such as Cookie-Editor
// ({name, value, domain, path, expirationDate, secure, httpOnly, sameSite: "no_restriction"|"lax"|...}).
export function normalizeCookies(list) {
  if (!Array.isArray(list)) throw new Error('cookies file must contain a JSON array');
  const ss = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
  return list.filter(c => c && c.name && /(^|\.)humblebundle\.com$/.test(String(c.domain || c.host || '').replace(/^\./, '')))
    .map(c => {
      const out = { name: c.name, value: String(c.value ?? ''), domain: c.domain || c.host, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly,
        sameSite: ss[String(c.sameSite || '').toLowerCase()] || (['Lax', 'Strict', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax') };
      const exp = c.expires ?? c.expirationDate;
      if (typeof exp === 'number' && exp > 0 && !c.session) out.expires = Math.floor(exp);
      if (out.sameSite === 'None') out.secure = true;
      return out;
    });
}

// Strip anything that could carry a credential before it reaches a log.
export const redact = s => String(s).replace(/https?:\/\/\S+/g, '<url>').replace(/[?&]t=[^&\s"']+/g, '?t=<token>');
