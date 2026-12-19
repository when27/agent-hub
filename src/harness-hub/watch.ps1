# Lists the harness processes of this computer every few seconds and prints one JSON line only
# when the list changes. Ends when stdin closes, so it never outlives the window process.
$ErrorActionPreference = "SilentlyContinue"
$IntervalMs = 4000
$wanted = @("claude", "codex", "agy", "antigravity", "dsh", "deepseek harness")

$stdin = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 1
$readTask = $null
try { $readTask = $stdin.ReadAsync($buffer, 0, 1) } catch { }

$last = $null
$first = $true
while ($true) {
  if ($readTask -and $readTask.IsCompleted) { break }

  $list = New-Object System.Collections.ArrayList
  try {
    $found = Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.ProcessName -and ($wanted -contains $_.ProcessName.ToLowerInvariant())
    }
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
      }
      [void]$list.Add($entry)
    }
  } catch { }

  $sorted = @($list | Sort-Object pid)
  if ($sorted.Count -eq 0) {
    $json = "[]"
  } else {
    $json = ConvertTo-Json -InputObject $sorted -Compress -Depth 3
    if (-not $json.StartsWith("[")) { $json = "[" + $json + "]" }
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