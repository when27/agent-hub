# Lists the processes of this computer whose lowercase name matches -Match every few seconds and
# prints one JSON line only when the list changes. Ends when stdin closes, so it never outlives the
# window process. Only ids (of the process and its parents), process names, executable paths and a
# window flag are reported; command lines and window titles are never read.
param([Parameter(Mandatory = $true)][string]$Match)
$ErrorActionPreference = "SilentlyContinue"
$IntervalMs = 4000
$MaxParents = 8
$startOf = @{}
$parentsOf = @{}

# The parents of every listed process, nearest first. Reading the full process table is slow, so it
# happens only when a new process shows up, also one that got the id of an ended one. A parent that started later only reuses the id.
function Update-Parents($found) {
  $starts = @{}
  $changed = $false
  foreach ($process in $found) {
    $id = [int]$process.Id
    $started = 0
    try { $started = $process.StartTime.Ticks } catch { }
    $starts[$id] = $started
    if ($script:startOf[$id] -ne $started) { $changed = $true }
  }
  $script:startOf = $starts
  if (-not $changed) { return }
  $table = @{}
  foreach ($row in @(CimCmdlets\Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)) {
    $table[[int]$row.ProcessId] = $row
  }
  $script:parentsOf = @{}
  foreach ($id in $starts.Keys) {
    $parents = @()
    $row = $table[$id]
    while ($row -and $parents.Count -lt $MaxParents) {
      $parent = $table[[int]$row.ParentProcessId]
      if (-not $parent -or $parent.CreationDate -gt $row.CreationDate) { break }
      $parentId = [int]$parent.ProcessId
      if ($parentId -eq 0 -or $parents -contains $parentId) { break }
      $parents += $parentId
      $row = $parent
    }
    $script:parentsOf[$id] = $parents
  }
}

$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 1
$readTask = $null
try { $readTask = $stdin.ReadAsync($buffer, 0, 1) } catch { }

$last = $null
$first = $true
while ($true) {
  if ($readTask -and $readTask.IsCompleted) { break }

  $list = New-Object System.Collections.ArrayList
  $ok = $true
  try {
    $all = @(Get-Process -ErrorAction Stop)
    $found = @($all | Where-Object { $_.ProcessName -and $_.ProcessName.ToLowerInvariant() -match $Match })
    Update-Parents $found
    foreach ($process in $found) {
      $path = ""
      try { $path = [string]$process.Path } catch { $path = "" }
      $window = $false
      try { $window = ([IntPtr]$process.MainWindowHandle -ne [IntPtr]::Zero) } catch { $window = $false }
      $entry = [pscustomobject]@{
        pid = [int]$process.Id
        name = [string]$process.ProcessName
        path = $path
        window = [bool]$window
        parents = @($parentsOf[[int]$process.Id])
      }
      [void]$list.Add($entry)
    }
  } catch { $ok = $false }

  if (-not $ok) {
    # Enumeration failed: report unknown/unavailable instead of pretending no harness is open.
    $json = "null"
  } else {
    $sorted = @($list | Sort-Object pid)
    if ($sorted.Count -eq 0) {
      $json = "[]"
    } else {
      $json = ConvertTo-Json -InputObject $sorted -Compress -Depth 3
      if (-not $json.StartsWith("[")) { $json = "[" + $json + "]" }
    }
  }
  if ($first -or ($json -ne $last)) {
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    $last = $json
    $first = $false
  }

  $elapsed = 0
  while ($elapsed -lt $IntervalMs) {
    if ($readTask -and $readTask.IsCompleted) { break }
    $sleep = [Math]::Min(200, $IntervalMs - $elapsed)
    Start-Sleep -Milliseconds $sleep
    $elapsed += $sleep
  }
  if ($readTask -and $readTask.IsCompleted) { break }
}
exit 0
