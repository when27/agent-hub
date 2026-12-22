# Bash and shell scripts

Check: `bash -n script.sh`, `shellcheck script.sh`. macOS ships Bash 3.2 and BSD tools; `/bin/sh` on Debian and Ubuntu is dash, on Alpine BusyBox.

**Start with** `#!/usr/bin/env bash` and `set -euo pipefail`. Know its gaps: `set -e` is off inside `if`, `&&`, `||` and functions called there, and `local x=$(cmd)` hides the failure. Write `local x; x=$(cmd)`.

**Traps**
- Quote every expansion: `"$file"`, `"$@"`, `"${items[@]}"`. Unquoted text is split and globbed.
- File names can hold spaces, line breaks and a leading `-`: `find . -print0 | while IFS= read -r -d '' file`, and `--` before names: `rm -- "$file"`.
- A pipe runs `while` in a subshell, so variables are lost: `while ...; done < <(cmd)`.
- `[ ]` needs quotes and spaces; `[[ ]]` is Bash only. `=` compares text, `-eq` numbers. The right side of `=~` stays unquoted.
- `$((08))` is an error (octal): `$((10#$value))`. `((count++))` returns failure when the old value is 0, which ends a `set -e` script: use `count=$((count + 1))`.
- `rm -rf "$dir/"` with an empty `$dir` hits the root: `"${dir:?}"`.
- `cd` can fail: `cd "$dir" || exit 1`. Use a subshell `( cd ...; ... )` to come back.
- Temporary files: `tmp=$(mktemp -d)` and `trap 'rm -rf "$tmp"' EXIT`.
- `echo` differs between shells: `printf '%s\n' "$text"`.
- `grep` returns 1 when nothing matches, and ends a `set -e` script: `|| true` when that is fine.
- `ssh` and `ffmpeg` in a `while read` loop eat its input: add `</dev/null`.
- CRLF line ends give `$'\r': command not found`.

**Differences**
- `sed -i` needs `sed -i ''` on macOS; `sed -i.bak` works on both. BSD has no `grep -P`, `readlink -f` only since macOS 12.3, and `date -d` is `date -v` or `date -j`.
- Not in Bash 3.2: `declare -A`, `mapfile`, `${x,,}`, `&>>`.
- Git Bash changes arguments that look like paths (`/c` becomes `C:/`): `MSYS_NO_PATHCONV=1`.

**Never** build a command from text and `eval` it. Use an array: `args=(-o "$out"); cmd "${args[@]}"`.
