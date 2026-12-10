"""Build library/ebooks/manifest.csv, checksums.md5 and checksums.sha1 from _meta/downloaded.jsonl.
Paths in the checksum files are relative to library/ebooks, so `cd library/ebooks && md5sum -c checksums.md5` works."""
import csv, json, os, sys
ROOT = os.environ.get('DATA_DIR') or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
LIB = os.path.join(ROOT, 'library', 'ebooks')
rows = {}
DONE = os.path.join(ROOT, '_meta', 'downloaded.jsonl')
if not os.path.exists(DONE) or not os.path.isdir(LIB):
    print('nothing downloaded yet; manifest not written'); sys.exit(0)
for line in open(DONE, encoding='utf-8'):
    if not line.strip(): continue
    r = json.loads(line)
    if r.get('how') == 'duplicate' or not r.get('md5'): continue
    if not os.path.exists(os.path.join(ROOT, r['path'])): continue
    rows[r['path']] = r
# md5/sha1 are computed from the downloaded file itself (for later corruption checks); Humble's listed checksums are not recorded here.
cols = ['publisher', 'title', 'format', 'path', 'size', 'md5', 'sha1', 'matched_humble_checksum', 'bundle', 'publisher_source', 'stored_as', 'downloaded_at']
def rel(p): return os.path.relpath(os.path.join(ROOT, p), LIB)
with open(os.path.join(LIB, 'manifest.csv'), 'w', newline='', encoding='utf-8') as fh:
    w = csv.writer(fh); w.writerow(cols)
    for r in sorted(rows.values(), key=lambda r: (r['publisher'].lower(), r['title'].lower(), r['filename'])):
        w.writerow([r['publisher'], r['title'], r.get('format'), rel(r['path']), r['size'], r['md5'], r['sha1'], {'matches-humble': 'yes', 'differs-from-humble': 'no'}.get(r.get('checksum'), 'n/a'),
                    r.get('bundle'), r.get('publisherSource'), r.get('how'), r.get('ts')])
for algo in ('md5', 'sha1'):
    with open(os.path.join(LIB, f'checksums.{algo}'), 'w', encoding='utf-8') as fh:
        for r in sorted(rows.values(), key=lambda r: r['path']): fh.write(f"{r[algo]}  {rel(r['path'])}\n")
print(f'{len(rows)} files written to manifest.csv / checksums.md5 / checksums.sha1')
