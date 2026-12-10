#!/usr/bin/env bash
# Resumable full run: download, then rebuild the manifest. This is the Docker entrypoint; it also works on a desktop.
#   src/run.sh [pass] [extra downloader args...]     pass 1 (default) or 2
# Restarts after unexpected errors (up to 20 times), waits for fresh cookies when the login expires.
# Exits 0 when finished, paused for low disk, or stopped on request, so `restart: on-failure` won't loop.
APP="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${DATA_DIR:-$APP/data}"
mkdir -p "$DATA" 2>/dev/null
cd "$DATA" || { echo "SETUP ERROR: cannot enter data folder $DATA"; exit 0; }
export DATA_DIR="$DATA"

# Preflight: the container user must be able to write the data folder and read the cookies.
if ! mkdir -p _meta library/ebooks 2>/dev/null || ! touch _meta/.write_test 2>/dev/null; then
  echo "SETUP ERROR: running as uid=$(id -u) gid=$(id -g), but $DATA is not writable by that user."
  echo "  data folder owner: $(stat -c 'uid=%u gid=%g' "$DATA" 2>/dev/null)"
  echo "  Fix: set PUID/PGID in .env to the owner of the data folder (run 'id' on the NAS), or chown the folder. See README.md."
  exit 0
fi
rm -f _meta/.write_test
COOKIES="${COOKIES_FILE:-$DATA/_meta/.secrets/cookies.json}"
if [ "${COOKIE_SOURCE:-file}" = file ] && [ ! -r "$COOKIES" ]; then
  echo "SETUP ERROR: cannot read $COOKIES as uid=$(id -u) (missing, or owned by another user)."
  echo "  Export your Humble cookies to that path and make the file readable by the container user. See README.md."
  exit 0
fi

PASS="${1:-${PASS:-1}}"; shift 2>/dev/null

# `docker stop` signals only this script. Pass it on to the downloader so in-flight files finish,
# and cut any wait short. (Without a trap, bash would die at once and Docker would kill node mid-file.)
child=0; sleeper=0; stopping=0
on_signal() {  # $1: forward the signal to node? (Ctrl+C in a terminal already reaches node directly)
  stopping=1
  if [ "$child" -ne 0 ] && kill -0 "$child" 2>/dev/null; then [ "$1" = forward ] && kill -TERM "$child" 2>/dev/null; return; fi
  [ "$sleeper" -ne 0 ] && kill "$sleeper" 2>/dev/null
  echo "RUN PAUSED on request"; exit 0
}
trap 'on_signal forward' TERM
trap 'on_signal' INT
pause() { sleep "$1" & sleeper=$!; wait "$sleeper"; sleeper=0; }   # a signal interrupts this wait at once
run_downloader() {
  node "$APP/src/download.mjs" --pass "$PASS" "$@" & child=$!
  wait "$child"; code=$?
  while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done  # a signal interrupts wait; keep waiting for node
  child=0
}

fails=0
while [ $fails -lt 20 ]; do
  run_downloader "$@"
  python3 -I "$APP/src/build_manifest.py"
  case $code in
    0) echo "RUN COMPLETE (pass $PASS) — summary in _meta/last_run.json"; exit 0 ;;
    3) echo "RUN PAUSED: free space below MIN_FREE_GB"; exit 0 ;;
    4|130) echo "RUN PAUSED on request"; exit 0 ;;
  esac
  [ $stopping -eq 1 ] || [ -e _meta/STOP ] && { echo "RUN PAUSED on request"; exit 0; }
  case $code in
    5) echo "$(date '+%F %T') LOGIN EXPIRED/MISSING: put a fresh cookies.json in place (see README); retrying in 10 min"
       pause 600; continue ;;
  esac
  fails=$((fails+1))
  echo "run exited with $code; restarting in 5 min (attempt $fails/20)"; pause 300
  [ -e _meta/STOP ] && { echo "RUN PAUSED on request"; exit 0; }
done
echo "giving up after 20 failed attempts; see _meta/download.log"
exit 1
