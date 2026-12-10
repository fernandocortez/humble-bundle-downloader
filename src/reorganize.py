"""Re-file downloads that landed in a bundle-name folder (no publisher was known at the time).

After adding aliases/bundles to src/publishers.json, this applies the rules again to items whose
publisher came from the bundle-name fallback, also trying EPUB/CBZ metadata. Matching items move to
library/ebooks/<Publisher>/<Title>/; _meta/downloaded.jsonl and the manifest/checksum files are updated.

Dry run by default:   python3 -I src/reorganize.py
Apply the moves:      python3 -I src/reorganize.py --apply
Docker (from the project folder, with your PUID:PGID):
  docker run --rm -u 1026:100 -v "$PWD/data:/data" --entrypoint python3 humble-downloader -I /app/src/reorganize.py [--apply]
Don't run it while a download is in progress. If the container was killed (no '=== end' in download.log),
add --force to skip that check.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import unicodedata

SRC = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get('DATA_DIR') or os.path.join(os.path.dirname(SRC), 'data')
META = os.path.join(ROOT, '_meta')
LIB = os.path.join(ROOT, 'library', 'ebooks')
DONE = os.path.join(META, 'downloaded.jsonl')
APPLY = '--apply' in sys.argv
FORCE = '--force' in sys.argv
OWNS_FILE = ('download', 'exists', 'hardlink')  # records whose path is their own file (duplicates point at another record's)


def seg(s, max_bytes=150):
    """Mirror of seg() in src/lib.mjs (test/lib.test.mjs checks they agree)."""
    s = unicodedata.normalize('NFC', str(s or ''))
    s = re.sub(r'[\x00-\x1f\x7f]', '', s)
    s = re.sub(r'\s*:\s*', ' - ', s)
    s = re.sub(r'[/\\]', '-', s)
    s = re.sub(r'[*?"<>|]', '', s)
    s = re.sub(r'\s+', ' ', s).strip()
    s = re.sub(r'^[.\s-]+|[.\s]+$', '', s)
    while len(s.encode()) > max_bytes:
        s = s[:-1]
    return s.strip() or '_untitled'


CFG = json.load(open(os.path.join(SRC, 'publishers.json'), encoding='utf-8'))
ALIASES, BUNDLES = CFG.get('aliases', {}), CFG.get('bundles', {})
SUFFIX = re.compile(r'[,\s]+(inc\.?|llc\.?|ltd\.?|limited|co\.,? ltd\.?|corp\.?|corporation|gmbh|s\.a\.)$', re.I)


def norm_publisher(p):
    """Mirror of normPublisher() in src/lib.mjs."""
    if not p:
        return None
    s = re.sub(r'[\u2018\u2019]', "'", p)
    s = re.sub(r'[®™]', '', s)
    s = re.sub(r'\s+', ' ', s)
    s = re.sub(r'[,\s]+$', '', s).strip()
    if s.lower() in ALIASES:
        return ALIASES[s.lower()]
    for _ in range(3):
        s = SUFFIX.sub('', s).strip()
    return ALIASES.get(s.lower()) or s or None


def publisher_from_bundle(bundle):
    """Mirror of publisherFromBundle() in src/lib.mjs."""
    if not bundle:
        return None
    if bundle in BUNDLES:
        return BUNDLES[bundle], 'bundle-map'
    m = re.search(r'\s(?:presented\s+)?by\s+(.+)$', bundle, re.I)
    if not m:
        return None
    p = m.group(1).strip()
    if re.search(r'&|,|\band\b', p, re.I) and p.lower() not in ALIASES:
        return None
    return norm_publisher(p), 'bundle-name'


def publisher_from_files(recs):
    for r in recs:
        if r['how'] in OWNS_FILE and r['ext'] in ('epub', 'cbz'):
            p = os.path.join(ROOT, r['path'])
            if not os.path.exists(p):
                continue
            try:
                out = subprocess.run([sys.executable, '-I', os.path.join(SRC, 'file_publisher.py'), p],
                                     capture_output=True, text=True, timeout=60, cwd=SRC).stdout
                pub = json.loads(out).get('publisher')
            except Exception:
                pub = None
            if pub:
                return norm_publisher(pub), 'file-metadata'
    return None


def free_target(path):
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    n = 2
    while os.path.exists(f'{base} ({n}){ext}'):
        n += 1
    return f'{base} ({n}){ext}'


def prune_empty(d):
    """Remove d and its now-empty parents, stopping at the library folder."""
    lib = os.path.abspath(LIB)
    d = os.path.abspath(d)
    while d.startswith(lib + os.sep):
        try:
            os.rmdir(d)
        except OSError:
            return
        d = os.path.dirname(d)


def save(recs, moves, final, retag):
    unmoved = set(moves) - set(final)  # only after a failed move
    stuck = {r['entitlement'] for r in recs if r['path'] in unmoved}
    if not final and not set(retag) - stuck:
        return  # nothing changed: leave downloaded.jsonl and its .bak alone
    for r in recs:
        r['path'] = final.get(r['path'], r['path'])
        if r.get('linkedFrom'):
            r['linkedFrom'] = final.get(r['linkedFrom'], r['linkedFrom'])
        if r['entitlement'] in retag and r['entitlement'] not in stuck:
            r['publisher'], r['publisherSource'] = retag[r['entitlement']]
    shutil.copy2(DONE, DONE + '.bak')
    tmp = DONE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        for r in recs:
            fh.write(json.dumps(r) + '\n')
    os.replace(tmp, DONE)


def main():
    if not os.path.exists(DONE):
        sys.exit('nothing downloaded yet')
    log = os.path.join(META, 'download.log')
    if os.path.exists(log) and not FORCE:
        lines = open(log, encoding='utf-8', errors='replace').read().splitlines()
        starts = [i for i, l in enumerate(lines) if '=== start' in l]
        ends = [i for i, l in enumerate(lines) if '=== end' in l]
        if starts and (not ends or starts[-1] > ends[-1]):
            sys.exit('a download run looks active (download.log has a start without an end); stop it first.\n'
                     'If the container was killed and nothing is running, re-run with --force.')
    recs = [json.loads(l) for l in open(DONE, encoding='utf-8') if l.strip()]
    by_ent = {}
    for r in recs:
        by_ent.setdefault(r['entitlement'], []).append(r)
    moves, retag = {}, {}  # old rel path -> new rel path; entitlement -> (publisher, source)
    for ent, rs in by_ent.items():
        if all(r.get('publisherSource') in ('bundle-fallback', 'unknown') for r in rs):
            found = publisher_from_bundle(rs[0].get('bundle')) or publisher_from_files(rs)
        elif rs[0].get('bundle') in BUNDLES and all(r.get('publisherSource') != 'file-metadata' for r in rs):
            found = (BUNDLES[rs[0]['bundle']], 'bundle-map')
        else:
            norm = norm_publisher(rs[0].get('publisher'))
            found = (norm, rs[0].get('publisherSource') or 'alias') if norm and norm != rs[0].get('publisher') else None
        if not found or found[0] == rs[0]['publisher']:
            continue
        pub, source = found
        retag[ent] = (pub, source)
        new_dir = os.path.join(LIB, seg(pub, 120), seg(rs[0]['title'], 150))
        for r in rs:
            dst = os.path.join(new_dir, os.path.basename(r['path']))
            src = os.path.join(ROOT, r['path'])
            # already there (e.g. moved by an earlier --apply that failed part-way): nothing to move
            if r['how'] in OWNS_FILE and r['path'] not in moves and os.path.exists(src) and os.path.abspath(src) != os.path.abspath(dst):
                moves[r['path']] = dst
    print(f'{len(retag)} items ({len(moves)} files) can move to a publisher folder')
    for ent, (pub, source) in sorted(retag.items(), key=lambda x: x[1][0]):
        r = by_ent[ent][0]
        print(f'  {r["publisher"][:60]!s:60} -> {pub} ({source}): {r["title"][:60]}')
    if not APPLY:
        print('\ndry run; nothing changed. Re-run with --apply to move the files.')
        return
    final = {}
    try:
        for old, new_abs in moves.items():
            new_abs = free_target(new_abs)
            os.makedirs(os.path.dirname(new_abs), exist_ok=True)
            shutil.move(os.path.join(ROOT, old), new_abs)
            final[old] = os.path.relpath(new_abs, ROOT)
            prune_empty(os.path.dirname(os.path.join(ROOT, old)))
    finally:  # record whatever moved, even if a move failed part-way, so downloaded.jsonl matches the disk
        save(recs, moves, final, retag)
    print(f'moved {len(final)} files; previous record kept as {os.path.relpath(DONE, ROOT)}.bak')
    sys.stdout.flush()
    subprocess.run([sys.executable, '-I', os.path.join(SRC, 'build_manifest.py')], cwd=SRC, check=False)


if __name__ == '__main__':
    main()
