#!/bin/sh
# Installs Starbay Pilot, or updates it. https://github.com/starbayhq/pilot
#
# Everything goes into one folder, ~/pilot: Pilot, its own Node.js, and your chats and settings. Set PILOT_HOME to
# choose another. The only thing outside is a link in ~/.local/bin, if your shell looks there.
set -eu

version='@version@'
archive='@archive@'
archive_sum='@sha256@'
node='26.15.1'
node_url="https://nodejs.org/dist/v$node"

fail() {
  printf '\n%s\n' "$1" >&2
  exit 1
}

# download <address> <SHA-256> <file>
download() {
  curl -fL --retry 5 --progress-bar -o "$3" "$1" || fail "Could not download $1. Check your connection and try again."
  if command -v sha256sum >/dev/null; then sum=$(sha256sum "$3"); else sum=$(shasum -a 256 "$3"); fi
  [ "${sum%% *}" = "$2" ] || fail "The download from $1 is damaged or has changed. Nothing was installed. Try again later."
}

get_node() {
  # The .tar.xz is half the size. macOS can always unpack it.
  if [ "$os" = darwin ] || command -v xz >/dev/null; then ext=tar.xz; else ext=tar.gz; fi
  case $os-$arch.$ext in
    darwin-arm64.tar.gz) expected=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515 ;;
    darwin-arm64.tar.xz) expected=6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20 ;;
    darwin-x64.tar.gz) expected=e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32 ;;
    darwin-x64.tar.xz) expected=ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9 ;;
    linux-arm64.tar.gz) expected=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5 ;;
    linux-arm64.tar.xz) expected=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420 ;;
    linux-x64.tar.gz) expected=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd ;;
    linux-x64.tar.xz) expected=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae ;;
  esac
  name=node-v$node-$os-$arch
  echo "Downloading Node.js $node, which Pilot runs on"
  download "$node_url/$name.$ext" "$expected" "$work/node.$ext"
  # Pilot needs node, and MCP servers need npx. The headers are only for building native code.
  tar -xf "$work/node.$ext" -C "$work" --exclude "$name/include" --exclude "$name/share"
  if ! problem=$("$work/$name/bin/node" --version 2>&1); then
    case $problem in
      *libatomic*) fail "Node.js needs the system library libatomic. Install it, then run the installer again:

  Debian or Ubuntu: sudo apt install libatomic1
  Fedora:           sudo dnf install libatomic" ;;
      *) fail "Node.js $node does not run on this system. Pilot needs a recent macOS, or a Linux with glibc 2.28 or newer.
$problem" ;;
    esac
  fi
  mkdir "$work/ready-node"
  mv "$work/$name" "$work/ready-node/$node"
}

get_pilot() {
  echo "Downloading Pilot $version"
  download "$archive" "$archive_sum" "$work/pilot.tar.gz"
  tar -xzf "$work/pilot.tar.gz" -C "$work"
  mkdir "$work/ready-app"
  mv "$work/pilot-$version" "$work/ready-app/$version"
}

write_launcher() {
  cat > "$work/pilot" <<EOF
#!/bin/sh
# Starts Starbay Pilot. The installer writes this file again with every update.
version='$version'
node='$node'
home='$home'
export INIT_CWD="\$PWD" PATH="\$PATH:\$home/node/\$node/bin"
# Your configuration and data are beside this file.
[ -n "\${PILOT_CONFIG:-}" ] || cd "\$home"
exec "\$home/node/\$node/bin/node" "\$home/app/\$version/packages/server/dist/server.mjs" "\$@"
EOF
  chmod 755 "$work/pilot"
  mv "$work/pilot" "$home/pilot"
}

# value <name> reads what the launcher of an earlier install says.
value() { sed -n "s/^$1='\(.*\)'\$/\1/p" "$home/pilot" 2>/dev/null || true; }

clean() {
  rm -rf -- "${work:?}"
  rmdir "${home:?}" 2>/dev/null || true
}

main() {
  home=${PILOT_HOME:-${HOME:?}/pilot}
  case $home in
    *\'*) fail 'Choose a PILOT_HOME without an apostrophe.' ;;
    /*) ;;
    *) fail 'PILOT_HOME has to start with a slash.' ;;
  esac
  case $(uname -s) in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail 'This installer is for Linux and macOS. To build Pilot yourself, see https://github.com/starbayhq/pilot#try-it' ;;
  esac
  case $(uname -m) in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "Pilot has no Node.js for $(uname -m)." ;;
  esac
  old_version=$(value version)
  # Never write into a folder that someone else made, such as a clone of the repository.
  if [ -z "$old_version" ] && [ -d "$home" ] && [ -n "$(ls -A "$home" | grep -v '^\.install\.')" ]; then
    fail "$home exists already, and this installer didn't make it. To install somewhere else, put PILOT_HOME=\"\$HOME/another-folder\" before sh."
  fi

  umask 077
  mkdir -p "$home"
  # On the same disk as the rest, so that each part appears complete or not at all.
  work=$(mktemp -d "$home/.install.XXXXXX")
  trap clean EXIT
  trap 'exit 1' HUP INT TERM
  [ -x "$home/node/$node/bin/node" ] || get_node
  [ -d "$home/app/$version" ] || get_pilot
  # Both downloads worked. From here on it takes a moment.
  mkdir -p "$home/node" "$home/app"
  [ ! -d "$work/ready-node" ] || mv "$work/ready-node/$node" "$home/node/$node"
  [ ! -d "$work/ready-app" ] || mv "$work/ready-app/$version" "$home/app/$version"
  write_launcher

  command=$home/pilot
  link=$HOME/.local/bin/pilot
  case :$PATH: in
    *":$HOME/.local/bin:"*)
      if [ -L "$link" ] || [ ! -e "$link" ]; then
        mkdir -p "$HOME/.local/bin"
        ln -sf "$home/pilot" "$link"
        command=pilot
      fi ;;
  esac

  # Works only if Pilot runs in the background. An update from Settings restarts Pilot by itself.
  if [ -n "$old_version" ] && [ -z "${PILOT_UPDATING:-}" ] && "$home/pilot" service restart >/dev/null 2>&1; then
    printf '\nPilot %s is ready and running.\n' "$version"
  elif [ -n "$old_version" ]; then
    printf '\nPilot %s is ready. If Pilot is running, stop it and start it again: %s\n' "$version" "$command"
  elif [ -t 1 ]; then
    printf '\nPilot %s is in %s.\n' "$version" "$home"
    if said=$("$home/pilot" service on 2>&1); then
      printf '%s\n' "$said"
      link=$(printf '%s\n' "$said" | sed -n 's/^\(http[^ ]*#sign-in=[^ ]*\)$/\1/p')
      # Others on this computer can read the arguments of a program, and this link signs in.
      first=1000
      [ "$os" = linux ] || first=501
      if ps -axo uid= 2>/dev/null | awk -v me="$(id -u)" -v first="$first" '$1 != me && $1 >= first && $1 < 60000 { found = 1 } END { exit !found }'; then
        printf 'Open this link to sign in.\n'
      elif [ "$os" = darwin ]; then open "$link" || true
      elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null; then xdg-open "$link" >/dev/null 2>&1 || true
      fi
    else
      # For example in a container, or without systemd.
      printf '%s\n\nIt runs in this terminal instead. Press Ctrl+C to stop it. To start it again, run: %s\n\n' "$said" "$command"
      clean
      trap - EXIT HUP INT TERM
      exec "$home/pilot" </dev/null
    fi
  else
    printf '\nPilot %s is in %s. To start it, run: %s\n' "$version" "$home" "$command"
  fi
}

# A download that breaks off halfway defines functions and runs none of them.
main
