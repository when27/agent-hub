#!/bin/sh
set -eu

darwinGui=0
tempDir=""
errorFile=""
lockFile=""
clearFile=""
payloadDir=""

cleanup() {
  if [ -n "$tempDir" ] && [ -d "$tempDir" ]; then
    rm -rf "$tempDir" 2>/dev/null || true
  fi
  tempDir=""
  if [ -n "$errorFile" ] && [ -f "$errorFile" ]; then
    rm -f "$errorFile" 2>/dev/null || true
  fi
  errorFile=""
  if [ -n "$lockFile" ] && [ "$(cat "$lockFile" 2>/dev/null || true)" = "$$" ]; then
    rm -f "$lockFile" 2>/dev/null || true
  fi
  lockFile=""
  [ -z "$clearFile" ] || rm -f "$clearFile" 2>/dev/null || true
  clearFile=""
}

showNotification() {
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' \
      -e 'display notification (item 1 of argv) with title "Agent Hub"' \
      -e 'end run' -- "$1" >/dev/null 2>&1 || true
  fi
}

showDialog() {
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' \
      -e 'display dialog (item 1 of argv) buttons {"OK"} default button 1 with title "Agent Hub" with icon stop' \
      -e 'end run' -- "$1" >/dev/null 2>&1 || true
  fi
}

note() {
  if [ "$darwinGui" = "1" ]; then
    showNotification "$1"
  else
    printf '%s\n' "$1" >&2
  fi
}

fail() {
  printf '%s\n' "$1" >&2
  if [ "$darwinGui" = "1" ]; then
    showDialog "$1"
  fi
  exit 1
}

trap cleanup EXIT
trap 'cleanup; exit 1' HUP INT TERM

osName=$(uname -s)
if [ "$osName" = "Darwin" ] && [ "$#" -eq 1 ]; then
  case "$1" in
    -psn_*) shift ;;
  esac
fi

argCount=$#
if [ "$argCount" -eq 0 ]; then
  if [ "$osName" = "Darwin" ] && [ ! -t 1 ] && [ ! -t 2 ]; then
    darwinGui=1
  fi
fi

scriptDir=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

case "$osName" in
  Darwin) platform=darwin ;;
  Linux) platform=linux ;;
  *) fail "Agent Hub supports macOS and Linux only. Download the Windows launcher on Windows." ;;
esac

if [ "$platform" = "linux" ]; then
  musl=0
  if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      musl=1
    fi
  fi
  if [ "$musl" = "0" ]; then
    for muslFile in /lib/ld-musl-*.so.1; do
      if [ -e "$muslFile" ]; then
        musl=1
      fi
    done
  fi
  if [ "$musl" = "1" ]; then
    fail "Agent Hub cannot run on this Linux system because it uses musl instead of glibc. Official Node.js needs glibc; use Debian, Ubuntu, Fedora or another glibc distribution."
  fi
fi

machine=$(uname -m)
arch=""
if [ "$platform" = "darwin" ]; then
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = "1" ]; then
    arch=arm64
  else
    case "$machine" in
      arm64|aarch64) arch=arm64 ;;
      x86_64|amd64) arch=x64 ;;
    esac
  fi
else
  case "$machine" in
    x86_64|amd64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
  esac
fi
if [ -z "$arch" ]; then
  fail "Agent Hub supports x64 and arm64 computers. This computer reports $machine."
fi

home=${HOME:-}
if [ -z "$home" ] || [ ! -d "$home" ]; then
  fail "Cannot find your home folder. Check that it exists and run the launcher again."
fi
home=$(CDPATH= cd -P -- "$home" && pwd)

isCheckout() {
  [ -n "$1" ] || return 1
  [ -d "$1" ] || return 1
  [ ! -L "$1" ] || return 1
  [ -f "$1/bin/updater.js" ] || return 1
  [ -f "$1/package.json" ] || return 1
  [ ! -L "$1/bin" ] || return 1
  [ ! -L "$1/bin/updater.js" ] || return 1
  [ ! -L "$1/package.json" ] || return 1
  grep -q '"name": "agent-hub"' "$1/package.json" 2>/dev/null
}

checkout=0
root=""
if [ -n "${AGENT_HUB_ROOT:-}" ]; then
  if isCheckout "$AGENT_HUB_ROOT"; then
    root=$(CDPATH= cd -P -- "$AGENT_HUB_ROOT" && pwd)
    checkout=1
  else
    fail "AGENT_HUB_ROOT does not contain an Agent Hub checkout. Point it at the agent-hub folder or clear it and run the launcher again."
  fi
else
  candidate=$scriptDir
  case "$scriptDir" in
    *.app/Contents/MacOS)
      candidate=$(CDPATH= cd -P -- "$scriptDir/../../.." 2>/dev/null && pwd) || candidate=""
      ;;
  esac
  if [ -n "$candidate" ] && isCheckout "$candidate"; then
    root=$candidate
    checkout=1
  elif [ -n "$candidate" ]; then
    parent=$(CDPATH= cd -P -- "$candidate/.." 2>/dev/null && pwd) || parent=""
    if [ -n "$parent" ] && isCheckout "$parent"; then
      root=$parent
      checkout=1
    fi
  fi
fi

findPayloadDir() {
  for candidate in \
    "$scriptDir/payload" \
    "$scriptDir/Contents/Resources" \
    "$scriptDir/AgentHub.app/Contents/Resources"; do
    if [ -f "$candidate/agent-hub.json.gz" ] && [ -f "$candidate/bootstrap.mjs" ] && [ -f "$candidate/node-runtime.json" ]; then
      payloadDir=$candidate
      return 0
    fi
  done
  case "$scriptDir" in
    */Contents/MacOS)
      candidate="$scriptDir/../Resources"
      if [ -f "$candidate/agent-hub.json.gz" ] && [ -f "$candidate/bootstrap.mjs" ] && [ -f "$candidate/node-runtime.json" ]; then
        payloadDir=$candidate
        return 0
      fi
      ;;
  esac
  return 1
}

# Prints the major version number of the Node.js program in $1, or nothing when it does not start or says nothing readable.
nodeMajor() {
  nodeVersion=$("$1" --version 2>/dev/null) || return 0
  printf '%s\n' "$nodeVersion" | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p' | head -n 1
}

nodeExe=""
if [ -n "${AGENT_HUB_NODE:-}" ]; then
  case "$AGENT_HUB_NODE" in
    */*)
      if [ ! -f "$AGENT_HUB_NODE" ] || [ ! -x "$AGENT_HUB_NODE" ]; then
        fail "The Node path in AGENT_HUB_NODE was not found. Set it to Node.js 24 or newer, or clear it and run the launcher again."
      fi
      ;;
    *)
      if ! command -v "$AGENT_HUB_NODE" >/dev/null 2>&1; then
        fail "The Node path in AGENT_HUB_NODE was not found. Set it to Node.js 24 or newer, or clear it and run the launcher again."
      fi
      AGENT_HUB_NODE=$(command -v "$AGENT_HUB_NODE")
      ;;
  esac
  case "$AGENT_HUB_NODE" in
    /*) ;;
    *)
      AGENT_HUB_NODE=$(CDPATH= cd -P -- "$(dirname -- "$AGENT_HUB_NODE")" && pwd)/$(basename -- "$AGENT_HUB_NODE")
      ;;
  esac
  nodeExe=$AGENT_HUB_NODE
  major=$(nodeMajor "$nodeExe")
  if [ -z "$major" ] || [ "$major" -lt 24 ]; then
    fail "The Node.js in AGENT_HUB_NODE is too old or does not start. Set it to Node.js 24 or newer, or clear it and run the launcher again."
  fi
elif [ "$checkout" = "1" ] && command -v node >/dev/null 2>&1; then
  nodePath=$(command -v node)
  major=$(nodeMajor "$nodePath")
  if [ -n "$major" ] && [ "$major" -ge 24 ]; then
    nodeExe=$nodePath
  fi
fi

if [ -z "$nodeExe" ]; then
  if [ -z "$payloadDir" ]; then
    if ! findPayloadDir; then
      fail "Cannot find the Agent Hub launcher payload files. Download the launcher again."
    fi
  fi
  runtimeJson="$payloadDir/node-runtime.json"
  compact=$(tr '\n\r' '  ' < "$runtimeJson")
  version=$(printf '%s\n' "$compact" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  key="$platform-$arch"
  object=$(printf '%s\n' "$compact" | sed -n 's/.*"'"$key"'"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p' | head -n 1)
  file=$(printf '%s\n' "$object" | sed -n 's/.*"file"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  sha=$(printf '%s\n' "$object" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  if [ -z "$version" ] || [ -z "$file" ] || [ -z "$sha" ]; then
    fail "Agent Hub does not support this computer's platform or architecture. Download a launcher for this system if one is available."
  fi
  case "$file" in
    */*|*\\*) fail "The Agent Hub runtime record is damaged. Download the launcher again." ;;
    *.tar.gz) dirName=${file%.tar.gz} ;;
    *.zip) dirName=${file%.zip} ;;
    *) fail "The Agent Hub runtime record is damaged. Download the launcher again." ;;
  esac
  hubBase="$home/.agent-hub"
  runtimeRoot="$hubBase/runtime"
  runtimeDir="$runtimeRoot/$dirName"
  privateNode="$runtimeDir/bin/node"
  runtimeReady() {
    [ ! -L "$hubBase" ] && [ ! -L "$runtimeRoot" ] && [ ! -L "$runtimeDir" ] && \
      [ -f "$privateNode" ] && [ -x "$privateNode" ] && \
      [ -f "$runtimeDir/.complete" ] && \
      [ "$(cat "$runtimeDir/.complete" 2>/dev/null || true)" = "$sha" ]
  }
  if ! runtimeReady; then
    if [ -L "$hubBase" ] || [ -L "$runtimeRoot" ] || [ -L "$runtimeDir" ]; then
      fail "The Agent Hub runtime folder is a link. Remove it and run the launcher again."
    fi
    mkdir -p "$runtimeRoot" || fail "Cannot create the Agent Hub runtime folder. Check folder permissions and run the launcher again."
    wantLock="$runtimeRoot/.install.lock"
    clearLock="$wantLock.clear"
    # Whether the lock still says "$1". Older launchers made an empty folder.
    lockSays() {
      if [ -d "$wantLock" ]; then
        [ -z "$1" ]
      else
        said=$(cat "$wantLock" 2>/dev/null) && [ "$said" = "$1" ]
      fi
    }
    # Remove the lock of a launcher that is gone, if it still says "$1". Only the holder of $clearLock may do that. Two launchers
    # could otherwise see the same old lock, and the slower one would remove the new lock of the faster one.
    clearOldLock() {
      if (set -C; : > "$clearLock") 2>/dev/null; then
        clearFile=$clearLock
        # An empty lock can also be a new one whose owner is about to write its number.
        if lockSays "$1" && { [ -n "$1" ] || sleep 1; } && lockSays "$1"; then
          rm -rf "$wantLock" 2>/dev/null || true
        fi
        clearFile="" # first, because a signal during rm would otherwise remove the next launcher's file
        rm -f "$clearLock" 2>/dev/null || true
      elif (set -C; : > "$clearLock.old") 2>/dev/null; then
        clearFile="$clearLock.old"
        # One that is over a minute old was left by a launcher that was stopped right here. Only one launcher at a time looks and
        # removes it. A slower one would otherwise remove the new one of a faster launcher.
        find "$clearLock" -prune -mmin +1 -exec rm -f {} \; 2>/dev/null || true
        clearFile=""
        rm -f "$clearLock.old" 2>/dev/null || true
        sleep 1
      else
        find "$clearLock.old" -prune -mmin +1 -exec rm -f {} \; 2>/dev/null || true
        sleep 1
      fi
      lockWait=$((lockWait + 1))
    }
    lockWait=0
    refused=0
    ownsLock=1
    # With -C the shell itself refuses an existing file, in one step. Do not use mkdir as the lock: in
    # recent Ubuntu versions it can succeed for two launchers at the same moment.
    while ! (set -C; printf '%s\n' "$$" > "$wantLock") 2>/dev/null; do
      if runtimeReady; then
        ownsLock=0
        break
      fi
      if [ ! -e "$wantLock" ]; then
        # Its owner may have removed it just now. If it is still not there after several tries, the runtime
        # folder itself refuses the lock file, for example because it is read-only or full.
        if [ "$refused" -ge 10 ]; then
          fail "Cannot write to the Agent Hub runtime folder. Check folder permissions and free disk space, then run the launcher again."
        fi
        refused=$((refused + 1))
        sleep 0.1
        continue
      fi
      refused=0
      holderPid=$(cat "$wantLock" 2>/dev/null || true)
      if [ -n "$holderPid" ]; then
        # A lock older than 15 minutes is old even when its process number now belongs to another program, as on Windows.
        if [ "$lockWait" -lt 300 ] && { ! kill -0 "$holderPid" 2>/dev/null || [ -n "$(find "$wantLock" -prune -mmin +15 2>/dev/null || true)" ]; }; then
          clearOldLock "$holderPid"
          continue
        fi
      elif [ "$lockWait" -ge 5 ] && [ "$lockWait" -lt 300 ]; then
        clearOldLock ""
        continue
      fi
      if [ "$lockWait" -ge 300 ]; then
        fail "Another Agent Hub launcher is installing Node.js. Wait for it to finish and run the launcher again. If no other launcher is open, delete $wantLock first."
      fi
      lockWait=$((lockWait + 1))
      sleep 1
    done
    if [ "$ownsLock" = "1" ]; then
      lockFile=$wantLock
      # Only the lock owner writes here, so leftovers belong to a launcher that was killed.
      rm -rf "$runtimeRoot"/tmp.* 2>/dev/null || true
    fi
    if ! runtimeReady; then
      tempDir=$(mktemp -d "$runtimeRoot/tmp.XXXXXX") || fail "Cannot create a temporary folder. Check folder permissions and free disk space, then run the launcher again."
      archive=""
      if [ -n "${AGENT_HUB_NODE_ARCHIVE:-}" ]; then
        if [ ! -f "$AGENT_HUB_NODE_ARCHIVE" ]; then
          fail "The Node.js archive in AGENT_HUB_NODE_ARCHIVE was not found. Check the path or clear the variable and run the launcher again."
        fi
        archive=$AGENT_HUB_NODE_ARCHIVE
      else
        note "Downloading Node.js…"
        archive="$tempDir/$file"
        url="https://nodejs.org/dist/v$version/$file"
        if command -v curl >/dev/null 2>&1; then
          # Stop a download that makes no progress for a minute, but let a slow download that keeps moving finish.
          if [ "$darwinGui" = "1" ] || [ ! -t 2 ]; then
            curl -fLsS --connect-timeout 30 --speed-limit 1024 --speed-time 60 --retry 2 -o "$archive" "$url" || fail "Agent Hub could not download Node.js. Check your internet connection and proxy settings, then run the launcher again."
          else
            curl -fL --connect-timeout 30 --speed-limit 1024 --speed-time 60 --retry 2 -o "$archive" "$url" || fail "Agent Hub could not download Node.js. Check your internet connection and proxy settings, then run the launcher again."
          fi
        elif command -v wget >/dev/null 2>&1; then
          wget -q --timeout=30 -O "$archive" "$url" || fail "Agent Hub could not download Node.js. Check your internet connection and proxy settings, then run the launcher again."
        else
          fail "Install curl or wget to download Node.js, then run the launcher again."
        fi
      fi
      note "Verifying Node.js…"
      if command -v sha256sum >/dev/null 2>&1; then
        hashLine=$(sha256sum < "$archive") || fail "Cannot read the Node.js archive. Check folder permissions and run the launcher again."
      elif command -v shasum >/dev/null 2>&1; then
        hashLine=$(shasum -a 256 < "$archive") || fail "Cannot read the Node.js archive. Check folder permissions and run the launcher again."
      else
        fail "Install sha256sum or shasum to verify the Node.js download, then run the launcher again."
      fi
      actual=${hashLine%%[ 	]*}
      if [ "$actual" != "$sha" ]; then
        fail "The Node.js download checksum did not match. Check your internet connection or proxy, then run the launcher again."
      fi
      note "Extracting Node.js…"
      if ! command -v tar >/dev/null 2>&1; then
        fail "Install tar to extract Node.js, then run the launcher again."
      fi
      tar -xzf - -C "$tempDir" < "$archive" || fail "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again."
      extracted="$tempDir/$dirName"
      if [ ! -f "$extracted/bin/node" ]; then
        fail "The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the launcher again."
      fi
      if ! nodeCheck=$("$extracted/bin/node" --version 2>&1); then
        if [ -n "$nodeCheck" ]; then
          printf '%s\n' "$nodeCheck" >&2
        fi
        if [ "$platform" = "linux" ]; then
          fail "The downloaded Node.js cannot run on this system. Install libstdc++6 and libatomic1 with your package manager, then run the launcher again."
        fi
        fail "The downloaded Node.js cannot run on this system. Delete the .agent-hub runtime folder and run the launcher again."
      fi
      printf '%s\n' "$sha" > "$extracted/.complete" || fail "Cannot write the Agent Hub runtime record. Check folder permissions and free disk space, then run the launcher again."
      if ! runtimeReady; then
        if [ -L "$runtimeDir" ]; then
          fail "The Agent Hub runtime folder is a link. Remove it and run the launcher again."
        fi
        if [ -e "$runtimeDir" ]; then
          rm -rf "$runtimeDir" || fail "Cannot replace the Agent Hub runtime folder. Close Agent Hub and run the launcher again."
        fi
        if ! mv "$extracted" "$runtimeDir"; then
          if ! runtimeReady; then
            fail "Cannot install the Agent Hub runtime folder. Close Agent Hub and run the launcher again."
          fi
        fi
      fi
    fi
    cleanup
  fi
  nodeExe=$privateNode
fi

if [ -n "${PATH:-}" ]; then
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
else
  export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
fi

if [ "$checkout" = "1" ]; then
  cd -- "$root" || fail "Cannot open the Agent Hub folder."
  if [ "$argCount" -eq 0 ]; then
    set -- gui
  fi
  cleanup
  exec "$nodeExe" "$root/bin/updater.js" "$@"
fi

if [ -z "$payloadDir" ]; then
  if ! findPayloadDir; then
    fail "Cannot find the Agent Hub launcher payload files. Download the launcher again."
  fi
fi

note "Installing Agent Hub…"
bootstrap="$payloadDir/bootstrap.mjs"
payloadFile="$payloadDir/agent-hub.json.gz"
if [ "$darwinGui" = "1" ]; then
  errorFile=$(mktemp "${TMPDIR:-/tmp}/agenthub-error.XXXXXX" 2>/dev/null || true)
  if [ -n "$errorFile" ]; then
    if ! "$nodeExe" "$bootstrap" --payload "$payloadFile" 2>"$errorFile"; then
      message=$(cat "$errorFile" 2>/dev/null || true)
      rm -f "$errorFile" 2>/dev/null || true
      if [ -z "$message" ]; then
        message="Agent Hub could not be installed. Run the launcher again."
      fi
      fail "$message"
    fi
  else
    if ! "$nodeExe" "$bootstrap" --payload "$payloadFile"; then
      fail "Agent Hub could not be installed. Run the launcher again."
    fi
  fi
  if [ -n "$errorFile" ]; then
    rm -f "$errorFile" 2>/dev/null || true
  fi
else
  if ! "$nodeExe" "$bootstrap" --payload "$payloadFile"; then
    exit 1
  fi
fi

appRoot="$home/.agent-hub/app"
if [ ! -f "$appRoot/bin/updater.js" ]; then
  fail "Agent Hub is not installed correctly. Run the launcher again."
fi
cd -- "$appRoot" || fail "Cannot open the Agent Hub app folder."
if [ "$argCount" -eq 0 ]; then
  set -- gui
fi
note "Starting Agent Hub…"
if [ "$darwinGui" = "1" ]; then
  errorFile=$(mktemp "${TMPDIR:-/tmp}/agenthub-error.XXXXXX" 2>/dev/null || true)
  if [ -n "$errorFile" ]; then
    if ! "$nodeExe" "$appRoot/bin/updater.js" "$@" 2>"$errorFile"; then
      message=$(cat "$errorFile" 2>/dev/null || true)
      if [ -z "$message" ]; then
        message="Agent Hub could not start the manager. Run ~/.agent-hub/bin/agent-hub doctor in a terminal for details."
      fi
      fail "$message"
    fi
    cleanup
    exit 0
  fi
fi
cleanup
exec "$nodeExe" "$appRoot/bin/updater.js" "$@"
