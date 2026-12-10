"""Export your humblebundle.com login cookies from Firefox into cookies.json for the downloader.

Usage:  python3 -I tools/export_cookies.py cookies.json [FIREFOX_PROFILE_DIR]

Log in to humblebundle.com in Firefox first and leave Firefox open (the session cookie only lives in
Firefox's session store). The profile is found automatically on Linux, macOS and Windows; pass the
profile folder (about:profiles -> Root Directory) if you use a non-default one.
The output is a live login: keep it private. It is written with permissions 600.
"""
import glob
import json
import os
import shutil
import sqlite3
import sys
import tempfile


def profile_dirs():
    home = os.path.expanduser('~')
    roots = [
        os.path.join(home, '.mozilla', 'firefox'),
        os.path.join(home, '.config', 'mozilla', 'firefox'),
        os.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
        os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
        os.path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles'),
        os.path.join(os.environ.get('APPDATA', ''), 'Mozilla', 'Firefox', 'Profiles'),
    ]
    found = []
    for r in roots:
        found += [p for p in glob.glob(os.path.join(r, '*')) if os.path.exists(os.path.join(p, 'cookies.sqlite'))]
    # most recently used profile first
    return sorted(found, key=lambda p: os.path.getmtime(os.path.join(p, 'cookies.sqlite')), reverse=True)


def mozlz4(path):
    """Decompress Firefox's mozLz4 session-store format (LZ4 block with a magic header)."""
    d = open(path, 'rb').read()
    assert d[:8] == b'mozLz40\0', 'not a mozLz4 file'
    src = d[12:]
    out = bytearray()
    i = 0
    while i < len(src):
        t = src[i]
        i += 1
        lit = t >> 4
        if lit == 15:
            while True:
                b = src[i]
                i += 1
                lit += b
                if b != 255:
                    break
        out += src[i:i + lit]
        i += lit
        if i >= len(src):
            break
        off = src[i] | src[i + 1] << 8
        i += 2
        m = t & 15
        if m == 15:
            while True:
                b = src[i]
                i += 1
                m += b
                if b != 255:
                    break
        m += 4
        s = len(out) - off
        for k in range(m):
            out.append(out[s + k])
    return json.loads(bytes(out))


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    out_path = sys.argv[1]
    profiles = [sys.argv[2]] if len(sys.argv) > 2 else profile_dirs()
    if not profiles:
        sys.exit('No Firefox profile found; pass the profile folder as the second argument (see about:profiles).')
    profile = profiles[0]
    cookies = {}
    tmp = tempfile.mkdtemp()
    try:
        for f in glob.glob(os.path.join(profile, 'cookies.sqlite*')):  # copy: Firefox keeps the db locked
            shutil.copy(f, tmp)
        db = sqlite3.connect(os.path.join(tmp, 'cookies.sqlite'))
        rows = db.execute("select host,name,value,path,expiry,isSecure,isHttpOnly from moz_cookies where host = 'humblebundle.com' or host like '%.humblebundle.com'")
        for h, n, v, p, e, s, ho in rows:
            e = e / 1000 if e > 1e11 else e
            cookies[(h, n, p)] = dict(name=n, value=v, domain=h, path=p, expires=e, secure=bool(s), httpOnly=bool(ho), sameSite='Lax')
        db.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    # session-only cookies (the ory_session_* login) are only in the session store
    ss = os.path.join(profile, 'sessionstore-backups', 'recovery.jsonlz4')
    if os.path.exists(ss):
        for c in mozlz4(ss).get('cookies', []):
            if c.get('host', '').lstrip('.') == 'humblebundle.com' or c.get('host', '').endswith('.humblebundle.com'):
                cookies[(c['host'], c['name'], c.get('path', '/'))] = dict(
                    name=c['name'], value=c['value'], domain=c['host'], path=c.get('path', '/'),
                    secure=bool(c.get('secure')), httpOnly=bool(c.get('httponly')), sameSite='Lax')
    fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as fh:
        json.dump(list(cookies.values()), fh)
    has_sess = any(n.startswith('ory_session') for _, n, _ in cookies)
    print(f'exported {len(cookies)} humblebundle.com cookies from {os.path.basename(profile)}; login session present: {has_sess}')
    if not has_sess:
        print('No login session found: log in to humblebundle.com in this Firefox profile (and keep Firefox open), then run again.')
    sys.exit(0 if has_sess else 2)


if __name__ == '__main__':
    main()
