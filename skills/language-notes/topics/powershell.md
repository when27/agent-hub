# PowerShell

Check: `Invoke-ScriptAnalyzer file.ps1` when it is installed; `$PSVersionTable.PSVersion` for the version.

Two versions: Windows PowerShell 5.1 (`powershell.exe`, on every Windows) and PowerShell 7 (`pwsh`).

**Not in 5.1:** `&&`, `||`, `? :`, `??`, `?.`, `ForEach-Object -Parallel`, `ConvertFrom-Json -AsHashtable`, `$IsWindows`. Files: `>` and `Out-File` write UTF-16, `Set-Content` the ANSI code page, and `-Encoding utf8` adds a BOM. A `.ps1` without a BOM is read as ANSI, so non-ASCII text breaks.

**Traps**
- Everything a function prints or leaves unassigned is part of its result. Use `$null = $list.Add(1)` or `[void]`; `return` does not limit the output.
- One result comes back as a single object, none as `$null`. Force a list with `@(...)`; keep one with `return ,$list`.
- `-eq` on a list filters it. Write `$null -eq $value`, with `$null` on the left.
- Text comparison ignores case; `-ceq`, `-cmatch` and `-creplace` do not. `-match` and `-replace` use regular expressions, `-like` wildcards.
- Function calls take spaces, no parentheses or commas: `Get-Thing $a $b`. `Get-Thing($a, $b)` passes one list.
- `"$item.Name"` puts in only `$item`: write `"$($item.Name)"`. Single quotes take text as it is.
- Most errors do not stop the script: `$ErrorActionPreference = 'Stop'`, or `-ErrorAction Stop` inside `try`. A program that fails throws nothing: check `$LASTEXITCODE` after each one. `$?` changes with every command.
- In 5.1, `2>&1` on a program turns its error lines into error records and can stop the script under `Stop`.
- Paths with `[` or `]` need `-LiteralPath`. .NET functions use the process folder, not `$PWD`: pass full paths.
- `$input`, `$args`, `$matches`, `$host`, `$home`, `$error` and `$pid` are taken: do not use them as variables.
- `ConvertTo-Json` cuts at depth 2: pass `-Depth`. Large lists: `[System.Collections.Generic.List[object]]`, because `+=` copies the array each time.
- Arguments with inner quotes reach programs broken in 5.1 and up to 7.2. Pass them through a file or stdin.

**Shape:** `[CmdletBinding(SupportsShouldProcess)] param([Parameter(Mandatory)][string]$Path)`, approved verbs (`Get-Verb`), `Join-Path $PSScriptRoot 'file'`, `Remove-Item -LiteralPath $path -Recurse -Force` only after checking that `$path` is not empty.
