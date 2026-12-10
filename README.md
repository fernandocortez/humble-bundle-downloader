# humble-bundle-downloader

Download your entire Humble Bundle **ebook and comics library**, sorted into publisher folders, with
checksums for every file. It's built to run unattended for many hours in **Docker on a Synology NAS**,
so the multi-terabyte transfer doesn't run through your desktop or count against a metered connection.
It also runs on any other Docker host, or directly on Linux, macOS or Windows (WSL).

```
library/ebooks/
├── No Starch Press/
│   └── The Rust Programming Language, 3rd Edition/
│       ├── rustprogramminglanguage3rdedition.epub
│       └── rustprogramminglanguage3rdedition.pdf
├── Kodansha/
│   └── Fairy Tail Vol. 12/fairytail_vol12.cbz
├── manifest.csv        ← one row per file: publisher, title, format, size, md5, sha1, bundle, …
├── checksums.md5       ← `md5sum -c checksums.md5` verifies the whole library
└── checksums.sha1
```

For scale: a library of about 8,000 items (14,000 files, 1.6 TB) took about 11 hours on a
Synology DS1520+, averaging 40 MB/s with 4 parallel downloads.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Setup on a Synology NAS](#setup-on-a-synology-nas)
- [Monitoring, pausing and resuming](#monitoring-pausing-and-resuming)
- [Configuration](#configuration)
- [What gets downloaded](#what-gets-downloaded)
- [Output and verification](#output-and-verification)
- [Publisher folders](#publisher-folders)
- [Troubleshooting](#troubleshooting)
- [Running without a NAS](#running-without-a-nas)
- [Development](#development)
- [Limitations](#limitations)
- [Privacy and security](#privacy-and-security)
- [Disclaimer](#disclaimer)

## Features

- **Whole library, hands-off.**
  - It fetches the current list of everything you own, then walks every bundle and purchase.
  - It downloads every ebook, comic and PDF extra.
- **Resumable everywhere.**
  - Partial files continue where they stopped.
  - Finished files are never downloaded again.
  - It's safe to stop and start at any time.
- **Organized by publisher.**
  - The publisher comes from the bundle name ("…presented by Kodansha"), a configurable map, or the EPUB/CBZ's own metadata.
  - If none of those work, the bundle name is used as the folder.
- **Verified.**
  - Each file is checked against Humble's md5.
  - If a publisher re-uploaded a file and Humble's checksum is stale, a structural check (PDF/ZIP/RAR/MOBI) decides whether to accept it.
  - The md5 and sha1 of each downloaded file are written to `checksums.md5` and `checksums.sha1`, for corruption checks later.
- **Deduplicated.**
  - The same book often appears in several bundles; it's downloaded once.
  - Each extra copy is a hard link, so it takes no extra space.
- **NAS-friendly.**
  - Runs as your NAS user.
  - Stops cleanly at a free-space floor.
  - Waits for fresh cookies if your login expires instead of failing.
  - Writes a plain-text log and a run summary.
- **Resilient to Humble's site updates.**
  - If Humble redeploys and the internal action IDs change, they're looked up again by name automatically.

## How it works

Humble's library is a Next.js web app with no public API. The downloader drives a **headless Firefox**
(Playwright) that is logged in with **your own session cookies**. It then does what the web page does:

1. It loads `/home/library`, captures the request the page uses to list your items, and replays it
   with a large page size. The result is saved as `_meta/all_entitlements.json`.
2. For each bundle or purchase, it reads the server-rendered page. That page holds each file's name,
   size, md5 and sha1.
3. For each item, it calls the same server action the site uses to create **signed download links**
   (`getSignedUrlsForEntitlements`).
4. `curl` streams each file from Humble's CDN into `library/ebooks/.incoming/`, resuming partial files.
   After it is checksummed, the file is moved to `library/ebooks/<Publisher>/<Title>/`.
5. Every file is recorded in `_meta/downloaded.jsonl`. When the run ends, `manifest.csv` and the
   checksum files are rebuilt from that record.

## Requirements

- A Synology NAS with **Container Manager**. That means DSM 7.2 or later on an x86-64 model, such as
  the DS920+, DS1520+, DS923+ or DS1621+. Any other Docker host with Compose v2 also works.
- **RAM:** about 1–2 GB while running. The container is capped at 3 GB.
- **Disk:** enough free space for your library. Check the sizes on Humble's site; it can easily be 1 TB or more.
- A computer with **Firefox** logged in to humblebundle.com, to export your login cookies once.
  Other browsers work too; see [step 3](#3-give-it-your-humble-login).

## Setup on a Synology NAS

### 1. Put the project on the NAS

Pick a folder on the NAS, for example `/volume1/docker/humble-bundle-downloader`. Then do one of these:

- **Download the ZIP:** on GitHub, click **Code → Download ZIP**, extract it, and copy the folder to
  the NAS with File Station or an SMB share.
- **Use git over SSH:**
  ```sh
  cd /volume1/docker
  git clone https://github.com/fernandocortez/humble-bundle-downloader.git
  ```
  Git is available from Package Center or SynoCommunity.

### 2. Choose where the library goes, and which user owns it

Copy `.env.example` to `.env` in the project folder and edit it:

```ini
PUID=1026                         # your NAS user id
PGID=100                          # your NAS group id ("users" is 100)
DATA_PATH=./data                  # or e.g. /volume1/books/humble to use another shared folder
CONCURRENCY=4
MIN_FREE_GB=20
```

To find your `PUID`/`PGID`, enable SSH (Control Panel → Terminal & SNMP), log in, and run `id`.
On most units, the first admin user is `uid=1026 gid=100`.

Create the data folder and make sure that user owns it:

```sh
mkdir -p /volume1/docker/humble-bundle-downloader/data/_meta/.secrets
sudo chown -R 1026:100 /volume1/docker/humble-bundle-downloader/data     # your PUID:PGID
```

> Container Manager reads `.env` from the project folder. If your DSM version doesn't, put the same
> values directly into `compose.yaml`.

### 3. Give it your Humble login

The downloader uses your browser's Humble session. It never sees your password.

**Firefox (recommended):** log in to humblebundle.com and keep Firefox open. Then, on that computer, run:

```sh
python3 -I tools/export_cookies.py cookies.json
```

The script finds your Firefox profile on Linux, macOS and Windows. Pass the profile folder as a second
argument if you use a non-default profile; `about:profiles` shows where it is. It should report
`login session present: True`.

**Any other browser:** install a cookie-export extension such as **Cookie-Editor**. Open humblebundle.com
while logged in, export the cookies as **JSON**, and save the result as `cookies.json`. Both formats are accepted.

Copy `cookies.json` to the NAS as `data/_meta/.secrets/cookies.json`, then lock it down:

```sh
chmod 700 data/_meta/.secrets && chmod 600 data/_meta/.secrets/cookies.json
sudo chown -R 1026:100 data/_meta/.secrets          # your PUID:PGID
```

> This file is a live login to your Humble account. Keep it private, and never commit or share it.
> Don't click **Log out** on humblebundle.com while the NAS is downloading; that ends the shared session.

### 4. Start it

**Container Manager (GUI):**

1. Open **Container Manager → Project → Create**.
2. Set the project name to `humble`, and the path to the project folder.
3. Choose **Use existing compose.yaml**, then **Next → Done**. The image builds the first time,
   which downloads about 1 GB, and then the container starts.

**Or over SSH:**

```sh
cd /volume1/docker/humble-bundle-downloader
sudo docker compose up -d --build
```

The first thing in the log should be:

```
=== start pass 1 …
library list refreshed: 11213 items (9833 DRM-free downloads)
488 bundles/purchases with DRM-free downloads
[1] Some Book  (epub,pdf)  — Humble Book Bundle: …
  ✓ epub     12.3 MB   11.2 MB/s  Some Book
```

When the run finishes, the container stops by itself with exit code 0.
**DSM will send a "container stopped unexpectedly" notification anyway.** DSM sends that for every
container that exits on its own, including a clean finish. See [Did it finish or crash?](#did-it-finish-or-crash)

## Monitoring, pausing and resuming

| What | How |
|---|---|
| Progress summary | `sudo docker exec humble-downloader python3 -I /app/src/status.py` |
| Live log | `tail -f data/_meta/download.log`, or Container Manager → Container → humble-downloader → Log |
| Pause gracefully (in-flight files finish) | `touch data/_meta/STOP`; the container exits when they're done |
| Resume | `rm data/_meta/STOP`, then start the project or container again |
| Stop | Stop the container. Files already downloading finish first (up to 30 min, `stop_grace_period`); stop it again to abort at once. Partial files resume next time |
| Last run's result and failures | `data/_meta/last_run.json` |

`status.py` shows whether a run is active, files and GB so far, the bundle count (n of N), speed,
free disk, and anything that went wrong since you last checked.

> `data/_meta/download.log` is the complete record. Container Manager's log viewer, and its CSV
> export, can drop lines on long runs.

Everything resumes:

- **State:** kept in `data/_meta/downloaded.jsonl`.
- **Partial files:** kept in `data/library/ebooks/.incoming/`.

Re-running later is cheap. It refreshes the item list, skips everything already downloaded, and
fetches only new purchases.

## Configuration

These are set in `.env`, or directly in `compose.yaml`:

| Variable | Default | Meaning |
|---|---|---|
| `PUID` / `PGID` | `1026` / `100` | User and group the container runs as; they must own `DATA_PATH` |
| `DATA_PATH` | `./data` | Where `library/` and `_meta/` are stored |
| `CONCURRENCY` | `4` | Parallel downloads. 4 reaches about 40 MB/s; try 6–8 on gigabit |
| `MIN_FREE_GB` | `20` | No new file is started if free space would drop below this; the run pauses with exit code 3 |
| `TZ` | `UTC` | Container time zone. Log timestamps are always UTC |

The container's `command` is the **pass**: `["1"]` (the default) or `["2"]` (see below). Extra
downloader options can follow the pass, for example `command: ["1", "--retry-unavailable"]`:

| Option | Effect |
|---|---|
| `--limit N` | Process at most N items (handy for a first test) |
| `--bundle <id>` | Only one bundle (its `productEntitlementId` in `all_entitlements.json`) |
| `--concurrency N` | Overrides `CONCURRENCY` |
| `--dry-run` | List what would be downloaded, without downloading |
| `--no-refresh` | Reuse the saved item list instead of fetching it again |
| `--retry-unavailable` | Try again the files that were recorded as unavailable (see below) |
| `--sign-all` | Ignore links already embedded in pages and request fresh ones (debugging) |

## What gets downloaded

- **Pass 1** (the default) covers:
  - Every format of every ebook or comic in **PDF, EPUB, CBZ, CBR and ZIP**.
  - PDFs attached to games and software, such as artbooks and manuals.
  - **MOBI/PRC** only when an item has nothing else.
- **Pass 2** (optional) adds the MOBI/PRC copies of books that already have another format.
  In a library of 7,900 ebook items, every MOBI/PRC book also had a PDF or EPUB, and modern Kindles
  accept EPUB, so most people can skip it. To run it after pass 1, set `command: ["2"]` and start again.
- **Not downloaded:** game installers, software, audio, video, and Steam or other keys.

### Failures and "unavailable" files

At the end of a run, every failure is listed with its reason, in the log and in `_meta/last_run.json`.
Two kinds of failure are recorded in `_meta/unavailable.jsonl` and skipped on later runs:

- **Humble returns no download link** for a file. This happens to a handful of old items; the same
  button on the website doesn't work either.
- **The same broken file twice.** The download doesn't match Humble's checksum and fails the format
  check, twice with identical content. A copy is kept in `_meta/rejected/` so you can inspect it.

Start with `--retry-unavailable` to try them again later. Every other failure, such as network or
server trouble, is retried automatically on the next run.

## Output and verification

```
data/
├── library/ebooks/
│   ├── <Publisher>/<Title>/<file>
│   ├── manifest.csv           publisher, title, format, path, size, md5, sha1, matched_humble_checksum,
│   │                          bundle, publisher_source, stored_as (download/hardlink), downloaded_at
│   ├── checksums.md5
│   └── checksums.sha1
└── _meta/
    ├── .secrets/cookies.json  your login (private)
    ├── all_entitlements.json  everything you own, as Humble lists it
    ├── downloaded.jsonl       one record per file: the source of truth for resuming and the manifest
    ├── unavailable.jsonl      files skipped on purpose (see above)
    ├── last_run.json          outcome, stats and failures of the last run
    ├── download.log           full log
    └── STOP                   create this file to pause
```

To verify the library at any time (on the NAS over SSH):

```sh
cd data/library/ebooks && md5sum -c --quiet checksums.md5 && echo "all files OK"
```

These checksums are of the files as downloaded.
`matched_humble_checksum = no` means the publisher re-uploaded the file after Humble recorded its checksum, and the new file passed the format check.

Duplicates are **hard links**, not copies, so they take no extra space. Keep that in mind if you copy
the library somewhere else: use `rsync -H` to preserve them.

## Publisher folders

The publisher is decided in this order:

1. The bundle's entry in `src/publishers.json` → `bundles`.
2. The bundle name ("Humble Book Bundle: Linux by O'Reilly" → `O'Reilly`). Names with `&`, `,` or `and`
   are treated as multi-publisher bundles unless they're listed in `aliases`.
3. The publisher in the EPUB's OPF or the CBZ's `ComicInfo.xml`.
4. Otherwise, the **bundle name** itself becomes the folder.

`aliases` merge spelling variants ("O'Reilly Media, Inc." → `O'Reilly`). To improve the folders,
add entries to `src/publishers.json`, rebuild the image (`docker compose build`, or rebuild the project in
Container Manager; `src/` is copied into the image, so a restart alone won't see the change), then re-file
what's already downloaded.

The container exits when a run finishes, so start a one-off container from the same image and
volume. Run these from the project folder, with your own `PUID:PGID`:

```sh
sudo docker run --rm -u 1026:100 -v "$PWD/data:/data" --entrypoint python3 humble-downloader -I /app/src/reorganize.py           # preview
sudo docker run --rm -u 1026:100 -v "$PWD/data:/data" --entrypoint python3 humble-downloader -I /app/src/reorganize.py --apply   # move files
```

`reorganize.py` re-files items that landed in a bundle-name folder and merges publisher folders
whose names normalize to the same alias in `src/publishers.json`. It moves their files,
updates `downloaded.jsonl` (keeping a `.bak`), and rebuilds the manifest. It refuses to run while a
download looks active. If the container was killed (out of memory, or the NAS lost power) the log has
no end marker; when you're sure nothing is running, add `--force`.

## Troubleshooting

### Did it finish or crash?

Use either of these:

- Run `status.py`, or look at `data/_meta/last_run.json`. `"outcome": "complete"` with `"exitCode": 0` means it finished.
- Over SSH:
  ```sh
  sudo docker inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}} {{.State.FinishedAt}}' humble-downloader
  sudo docker logs --tail 3 humble-downloader        # ends with "RUN COMPLETE (pass 1)"
  ```

| Exit code | Meaning |
|---|---|
| `0` | Finished, paused for low disk, stopped on request, or a `SETUP ERROR` (exiting 0 keeps `restart: on-failure` from looping on a setup problem). The log says which. |
| `1` | Gave up after 20 automatic restarts, or download links could not be created for 5 items in a row (usually a Humble site change). |
| `137` with `OOMKilled true` | Out of memory: raise `mem_limit` or lower `CONCURRENCY`. |

### `SETUP ERROR: … not writable` or `EACCES: permission denied`

The container user (`PUID:PGID`) doesn't own the data folder. Run `id` over SSH, then
`sudo chown -R <uid>:<gid> <data folder>`, set the same values in `.env`, and start again.

### `SETUP ERROR: cannot read …/cookies.json`

The file is missing, or owned by another user. Re-check [step 3](#3-give-it-your-humble-login).

### `LOGIN EXPIRED/MISSING` or `LOGIN LOST`

Your Humble session ended, for example because you logged out or the session expired. If it ends
mid-run, files already downloading finish first and the run exits with code 5. Export
`cookies.json` again and copy it over the old one. The container checks every 10 minutes and continues
by itself; there's no need to restart it.

### `signing rejected …` / `discovered new signing action id`

Humble refused to create a download link for a moment, or redeployed its site. Short rejections are
retried with back-off, and a changed action ID is looked up again automatically. If links fail for
5 items in a row, the run stops with exit code 1 instead of failing your whole library. Bigger site
changes need a code update: please open an issue with the log lines. Redact anything after `?t=`.

### `checksum differs from Humble's listing (file structure OK…)`

This is informational. The publisher updated the file after Humble recorded its checksum.

### Slow downloads

Each stream usually tops out around 10–15 MB/s, so raise `CONCURRENCY`. CDN timeouts (`curl exit 28`)
are retried automatically.

## Running without a NAS

### Any Docker host

```sh
cp .env.example .env         # set PUID/PGID to `id -u`/`id -g`, DATA_PATH, …
mkdir -p data/_meta/.secrets && python3 -I tools/export_cookies.py data/_meta/.secrets/cookies.json
docker compose up -d --build
```

### Directly (Linux/macOS/WSL)

This needs Node.js 20 or later, Python 3, and curl.

```sh
npm ci
npx playwright install firefox                        # one-time browser download
mkdir -p data/_meta/.secrets
python3 -I tools/export_cookies.py data/_meta/.secrets/cookies.json
src/run.sh 1 --limit 5                                # try a few items first
src/run.sh                                            # everything (resumable; Ctrl+C stops gracefully)
python3 -I src/status.py
```

Set `COOKIE_SOURCE=firefox` to re-export cookies from Firefox automatically on every start.
`DATA_DIR` chooses the data folder (default `./data`).

## Development

```sh
npm ci && npm test        # unit tests: parsing, file selection, checks, publisher rules (no account needed)
```

| Path | What it is |
|---|---|
| `src/download.mjs` | The downloader: listing, signing, curl transfers, verification, filing |
| `src/lib.mjs` | Pure helpers (parsing, file selection, structure checks, naming), unit-tested |
| `src/run.sh` | Entrypoint: preflight checks, restart loop, manifest rebuild |
| `src/build_manifest.py` | Writes `manifest.csv` and the checksum files from `downloaded.jsonl` |
| `src/status.py` | Progress and health summary |
| `src/reorganize.py` | Re-files bundle-name folders after `publishers.json` changes |
| `src/file_publisher.py` | Reads publisher metadata from EPUB/CBZ, without extracting anything |
| `src/publishers.json` | Publisher aliases and the bundle → publisher map |
| `tools/export_cookies.py` | Exports Humble cookies from Firefox (runs on your computer, not the NAS) |
| `test/` | `node --test` unit tests |

Python scripts run with `python3 -I` (isolated mode) so downloaded files can never shadow a Python
module. The library is untrusted data, and only metadata is ever read from it.

Playwright versions: the `FROM mcr.microsoft.com/playwright:vX` tag in `Dockerfile` must match
`playwright` in `package.json`.

## Limitations

- This tool only uses the website. Humble can change the site at any time; small changes are handled
  automatically (see above), and larger ones need a code update.
- Ebooks, comics and PDF extras only. Game installers, software, audio and video aren't downloaded yet.
- The cookie exporter reads Firefox only. For other browsers, use a cookie-export extension.
- Only your own library is downloaded, with your own login. It's one account per data folder.

## Privacy and security

- Your login cookie stays on your NAS, in `data/_meta/.secrets/`. `.gitignore` excludes `data/`, `.env` and `cookies*.json`.
- Signed download URLs are redacted from logs (`?t=<token>`).
- The tool talks only to `humblebundle.com` and Humble's CDN. There's no telemetry.

## Disclaimer

This is an unofficial tool, not affiliated with or endorsed by Humble Bundle, Inc. Use it only to
download content you have purchased, for your personal use. Be gentle with Humble's servers: the
defaults keep the request rate modest.

## License

[MIT](LICENSE)
