#!/bin/sh
# Installs the release in a folder the way people do, starts it and opens its page. Used before publishing.
# The download of Pilot comes from that folder. Node.js comes from nodejs.org.
set -eu
dist=$(cd "${1:-dist}" && pwd)
if curl -s -o /dev/null http://127.0.0.1:1969/; then
  echo 'Another program uses port 1969, maybe your own Pilot. Stop it first.' >&2
  exit 1
fi
temp=$(mktemp -d)
server='' pilot=''
stop() {
  for process in $pilot $server; do
    kill "$process" 2>/dev/null || true
    wait "$process" || true
  done
  rm -rf -- "${temp:?}"
}
trap stop EXIT

(cd "$dist" && exec python3 -m http.server 18968 --bind 127.0.0.1 >/dev/null 2>&1) &
server=$!
sed "s|^archive='.*/|archive='http://127.0.0.1:18968/|" "$dist/install.sh" > "$temp/install.sh"
# Leave the real home folder alone.
export HOME="$temp"
curl -fsS --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null http://127.0.0.1:18968/install.sh
sh < "$temp/install.sh"

"$HOME/pilot/pilot" > "$temp/log" 2>&1 &
pilot=$!
curl -fsS --retry 30 --retry-delay 1 --retry-connrefused http://127.0.0.1:1969/healthz || { cat "$temp/log"; exit 1; }
curl -fsS http://127.0.0.1:1969/ | grep -q '<title>'
# Uses the running copy, as the owner would.
"$HOME/pilot/pilot" addon add goal --yes
"$HOME/pilot/pilot" addon list | grep '^goal  on'
kill "$pilot"
wait "$pilot"
pilot=''
# systemd reads services only from the real home folder, so this part is for macOS.
if [ "$(uname -s)" = Darwin ]; then
  "$HOME/pilot/pilot" service on
  curl -fsS http://127.0.0.1:1969/healthz
  "$HOME/pilot/pilot" service restart
  "$HOME/pilot/pilot" service off
  if curl -s -o /dev/null http://127.0.0.1:1969/; then echo 'The service is off but still answers.' >&2; exit 1; fi
fi
echo 'The release installs, starts, takes an add-on and stops.'
