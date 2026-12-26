// Windows shortcuts for the Start menu and the Startup folder.

// PowerShell functions that a script begins with. Shell.Application and not WScript.Shell: that one can't keep letters
// outside of the computer's own code page, so with a Chinese user name on an English Windows it stores question marks
// or fails. It only opens links that exist, and it gives back no more than 259 characters of the arguments.
export const SHORTCUT_FUNCTIONS = "$ErrorActionPreference = 'Stop'; $shell = New-Object -ComObject Shell.Application; "
  + "function Read-Link($path) { "
  + "$shell.NameSpace([IO.Path]::GetDirectoryName($path)).ParseName([IO.Path]::GetFileName($path)).GetLink }; "
  + "function Save-Link($path, $target, $arguments, $folder, $description) { "
  + "$new = Join-Path ([IO.Path]::GetTempPath()) ('agent-hub-' + [guid]::NewGuid() + '.lnk'); " // the old one stays until this is right
  + "try { [IO.File]::Create($new).Dispose(); $link = Read-Link $new; $link.Path = $target; $link.Arguments = $arguments; "
  + "$link.WorkingDirectory = $folder; $link.Description = $description; $link.Save(); "
  + "if (-not (Test-Path -LiteralPath (Read-Link $new).Path)) { throw 'Windows did not keep the target of the shortcut.' }; "
  // In one step where Windows can. A new file starts in the other folder too, because the Startup folder opens whatever is in it.
  + "$old = Test-Path -LiteralPath $path; if ($old) { try { [IO.File]::Replace($new, $path, [NullString]::Value) } catch { $old = $false } }; "
  + "if (-not $old) { [IO.File]::Copy($new, $path, $true) } "
  + "} finally { Remove-Item -LiteralPath $new -ErrorAction SilentlyContinue } }; ";

// The parts of a shell link file, in this order, and the bits that say which of them it has.
const HEADER_BYTES = 76;
const [HAS_ID_LIST, HAS_LINK_INFO, HAS_ARGUMENTS, IS_UNICODE] = [1, 2, 32, 128];
const STRINGS = [4, 8, 16, HAS_ARGUMENTS]; // description, relative path, folder, arguments

/** The arguments of a shortcut, read from the bytes of its file. Throws when it is damaged. */
export function shortcutArguments(data) {
  const flags = data.readUInt32LE(20);
  let at = HEADER_BYTES;
  if (flags & HAS_ID_LIST) at += 2 + data.readUInt16LE(at);
  if (flags & HAS_LINK_INFO) at += data.readUInt32LE(at);
  const isUnicode = Boolean(flags & IS_UNICODE);
  for (const flag of STRINGS) {
    if (!(flags & flag)) continue;
    const start = at + 2;
    at = start + data.readUInt16LE(at) * (isUnicode ? 2 : 1);
    if (at > data.length) throw new RangeError("The shortcut is cut off.");
    if (flag === HAS_ARGUMENTS) return data.toString(isUnicode ? "utf16le" : "latin1", start, at);
  }
  return "";
}
