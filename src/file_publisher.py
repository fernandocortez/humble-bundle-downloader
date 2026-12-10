"""Print the publisher embedded in an EPUB (OPF dc:publisher) or CBZ (ComicInfo.xml <Publisher>).
Reads metadata only; never extracts. Output: JSON {"publisher": str|null}. Run with python3 -I."""
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

MAX_XML = 2_000_000  # refuse oversized metadata entries


def read_member(z, name):
    info = z.getinfo(name)
    if info.file_size > MAX_XML:
        return None
    return z.read(name)


def local(tag):
    return tag.rsplit('}', 1)[-1]


def epub_publisher(z):
    names = set(z.namelist())
    opf = None
    if 'META-INF/container.xml' in names:
        root = ET.fromstring(read_member(z, 'META-INF/container.xml') or b'<x/>')
        for el in root.iter():
            if local(el.tag) == 'rootfile' and el.get('full-path'):
                opf = el.get('full-path')
                break
    if not opf or opf not in names:
        opf = next((n for n in names if n.lower().endswith('.opf')), None)
    if not opf:
        return None
    root = ET.fromstring(read_member(z, opf) or b'<x/>')
    for el in root.iter():
        if local(el.tag) == 'publisher' and (el.text or '').strip():
            return el.text.strip()
    return None


def comicinfo_publisher(z):
    for n in z.namelist():
        if n.rsplit('/', 1)[-1].lower() == 'comicinfo.xml':
            root = ET.fromstring(read_member(z, n) or b'<x/>')
            for el in root.iter():
                if local(el.tag) == 'Publisher' and (el.text or '').strip():
                    return el.text.strip()
    return None


def main(path):
    pub = None
    try:
        with zipfile.ZipFile(path) as z:
            pub = epub_publisher(z) if path.lower().endswith('.epub') else comicinfo_publisher(z)
    except Exception:
        pub = None
    if pub:
        pub = re.sub(r'\s+', ' ', pub)[:120]
    print(json.dumps({'publisher': pub}))


if __name__ == '__main__':
    main(sys.argv[1])
