#!/bin/sh
# Linux container helper: the container has no Node.js until the launcher
# downloads its private runtime, so this script runs the launcher and then
# hands the remaining checks to bin/check-fresh-install.js with that Node.
set -eu

scriptDir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
repoDir=$(CDPATH= cd -P "$scriptDir/.." && pwd)
base=""

cleanup() {
  if [ -n "$base" ] && [ -d "$base" ]; then
    rm -rf "$base" 2>/dev/null || true
  fi
}

trap cleanup EXIT
trap 'cleanup; exit 1' HUP INT TERM

archive="${AGENT_HUB_LAUNCHER_ARCHIVE:-$repoDir/dist/AgentHub-Linux.tar.gz}"
if [ ! -f "$archive" ]; then
  printf 'FAIL launcher archive: not found at %s\n' "$archive"
  exit 1
fi

nativeArchive="${AGENT_HUB_NATIVE_ARCHIVE:-}"
if [ -z "$nativeArchive" ]; then
  machine=$(uname -m)
  case "$machine" in
    x86_64) nativePlatform=linux-x64 ;;
    aarch64|arm64) nativePlatform=linux-arm64 ;;
    *) nativePlatform="" ;;
  esac
  if [ -n "$nativePlatform" ]; then
    candidate="$repoDir/dist/agent-hub-native-$nativePlatform.tar.gz"
    if [ -f "$candidate" ]; then
      nativeArchive=$candidate
    fi
  fi
fi

base=$(mktemp -d "${TMPDIR:-/tmp}/agent-hub-fresh.XXXXXX")
home="$base/home with space"
launcherDir="$base/launcher files"
tempDir="$base/temp"
mkdir -p "$home/.codex" "$home/.claude" "$launcherDir" "$tempDir"

if ! tar -xzf "$archive" -C "$launcherDir"; then
  printf 'FAIL launcher archive: cannot extract %s\n' "$archive"
  exit 1
fi
launcher="$launcherDir/agent-hub"
if [ ! -f "$launcher" ]; then
  printf 'FAIL launcher archive: missing agent-hub\n'
  exit 1
fi
chmod 755 "$launcher"

runWithEnv() {
  if [ -n "${AGENT_HUB_NODE_ARCHIVE:-}" ] && [ -n "$nativeArchive" ]; then
    env -i "HOME=$home" "PATH=/usr/bin:/bin" "TMPDIR=$tempDir" \
      "AGENT_HUB_NODE_ARCHIVE=$AGENT_HUB_NODE_ARCHIVE" \
      "AGENT_HUB_NATIVE_ARCHIVE=$nativeArchive" "$@"
  elif [ -n "${AGENT_HUB_NODE_ARCHIVE:-}" ]; then
    env -i "HOME=$home" "PATH=/usr/bin:/bin" "TMPDIR=$tempDir" \
      "AGENT_HUB_NODE_ARCHIVE=$AGENT_HUB_NODE_ARCHIVE" "$@"
  elif [ -n "$nativeArchive" ]; then
    env -i "HOME=$home" "PATH=/usr/bin:/bin" "TMPDIR=$tempDir" \
      "AGENT_HUB_NATIVE_ARCHIVE=$nativeArchive" "$@"
  else
    env -i "HOME=$home" "PATH=/usr/bin:/bin" "TMPDIR=$tempDir" "$@"
  fi
}

status=0
(cd "$launcherDir" && runWithEnv ./agent-hub install) >"$base/install.log" 2>&1 || status=$?
if [ "$status" -eq 0 ]; then
  printf 'PASS launcher install with a fresh HOME\n'
else
  printf 'FAIL launcher install with a fresh HOME (exit %s)\n' "$status"
  cat "$base/install.log" >&2 || true
  exit 1
fi

nodeBin=""
for candidate in "$home"/.agent-hub/runtime/node-*/bin/node; do
  if [ -x "$candidate" ]; then
    nodeBin="$candidate"
    break
  fi
done
if [ -z "$nodeBin" ]; then
  printf 'FAIL private Node runtime is available\n'
  exit 1
fi

testScript="$home/.agent-hub/app/bin/check-fresh-install.js"
if [ ! -f "$testScript" ]; then
  testScript="$scriptDir/check-fresh-install.js"
fi
if [ ! -f "$testScript" ]; then
  printf 'FAIL fresh install check script is available\n'
  exit 1
fi

status=0
(cd "$home" && runWithEnv "$nodeBin" "$testScript" \
  --existing-home "$home" --launcher "$launcher" --work-dir "$base") || status=$?
exit "$status"
