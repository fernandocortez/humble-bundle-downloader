"""Progress summary for the downloader. Run with: python3 -I src/status.py
(in Docker: docker exec humble-downloader python3 -I /app/src/status.py)
Remembers where it left off in _meta/.status_mark, so each call also reports what happened since the previous one."""
import json
import os
import re
import time

ROOT = os.environ.get('DATA_DIR') or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
M = os.path.join(ROOT, '_meta')
if not os.path.isdir(M):
    raise SystemExit(f'no download data in {ROOT} yet (has a run started?)')


def load_jsonl(p):
    return [json.loads(l) for l in open(p, encoding='utf-8') if l.strip()] if os.path.exists(p) else []


recs = load_jsonl(os.path.join(M, 'downloaded.jsonl'))
dl = [r for r in recs if r.get('how') in ('download', 'exists')]
got = sum(r['size'] for r in dl)
links = sum(1 for r in recs if r.get('how') == 'hardlink')
unavailable = load_jsonl(os.path.join(M, 'unavailable.jsonl'))
LOG = os.path.join(M, 'download.log')
lines = open(LOG, encoding='utf-8', errors='replace').read().splitlines() if os.path.exists(LOG) else []

# Is a run in progress? The newest '=== start' has no '=== end' after it.
last_start = max((i for i, l in enumerate(lines) if '=== start' in l), default=-1)
last_end = max((i for i, l in enumerate(lines) if '=== end' in l), default=-1)
running = last_start > last_end
try:
    last_run = json.load(open(os.path.join(M, 'last_run.json'), encoding='utf-8'))
except Exception:
    last_run = None

mark_f = os.path.join(M, '.status_mark')
try:
    mark = json.load(open(mark_f))
except Exception:
    mark = {'line': 0, 'bytes': got, 't': time.time()}
new = lines[mark['line']:] if mark['line'] <= len(lines) else lines
now = time.time()
rate = (got - mark['bytes']) / max(1, now - mark['t'])

st = os.statvfs(ROOT)
free = st.f_bavail * st.f_frsize
used = (st.f_blocks - st.f_bfree) * st.f_frsize

if running:
    print(f'state: RUNNING (since {lines[last_start][1:20]} UTC)')
elif last_run:
    print(f'state: not running — last run {last_run["outcome"]} at {last_run["endedAt"][:19].replace("T", " ")} UTC (exit {last_run["exitCode"]})')
else:
    print('state: not running')
print(f'library: {len(dl)} files, {got / 1e9:.1f} GB, +{links} hardlinked duplicates; {len(unavailable)} unavailable')
print(f'disk: {free / 1e9:.0f} GB free ({used / (used + free) * 100:.1f}% used)')
prog = [l for l in lines[last_start:] if '-- progress:' in l] if last_start >= 0 else []
if prog:
    m = re.search(r'bundle (\d+)/(\d+)', prog[-1])
    run_rate = re.search(r'\(([\d.]+) MB/s\)', prog[-1])
    if m:
        done_b, tot_b = int(m.group(1)), int(m.group(2))
        print(f'this run: bundle {done_b}/{tot_b} ({done_b / max(1, tot_b) * 100:.0f}%), {run_rate.group(1) if run_rate else "?"} MB/s average')
if running:
    print(f'since last check: {rate / 1e6:.1f} MB/s')
cnt = lambda pat: sum(1 for l in new if pat in l)
print(f'since last check: {cnt("✓")} ok, {cnt("! ")} checksum-differs, {cnt("retry ")} retries, {cnt("✗")} failures, {cnt("FATAL")} fatal')
for l in new:
    if any(k in l for k in ('✗', 'FATAL', 'PAUSE', 'discovered', 'signing action id unchanged', '=== end', 'failed:')):
        print('  ', l[:220])
if not running and last_run and last_run.get('failures'):
    print(f'failures in last run ({len(last_run["failures"])}):')
    for f in last_run['failures']:
        print(f'   {f["title"]} — {f["filename"]}: {f["reason"][:120]}')
try:
    with open(mark_f, 'w', encoding='utf-8') as fh:
        json.dump({'line': len(lines), 'bytes': got, 't': now}, fh)
except OSError:
    pass  # read-only access is fine; the next call just reports from the old mark
