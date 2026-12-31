# Agent Hub installer for Windows. Run it with:
#   irm https://github.com/when27/agent-hub/releases/latest/download/install.ps1 | iex
# It runs only programs signed by Microsoft or the OpenJS Foundation, so it also suits computers
# where Smart App Control blocks the unsigned launcher. The build fills in the names between
# double underscores. Constrained Language Mode allows cmdlets and native programs only, so there
# are no .NET calls here, and nothing may call exit while iex runs it in the user's own window.
& {
    param([string]$ScriptFile, [string[]]$Arguments)

    # Native programs may write to stderr without failing; every cmdlet below stops on its own errors.
    $ErrorActionPreference = 'Continue'
    $ProgressPreference = 'SilentlyContinue'
    if (-not $ScriptFile -or $null -eq $Arguments) { $Arguments = @() }
    $jsonOutput = $Arguments -contains '--json'
    $exitCode = 0

    function Write-Note([string]$Message) {
        if (-not $jsonOutput) { Write-Host $Message }
    }

    function Test-Link([string]$Path) {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        if (-not $item) { return $false }
        return ("$($item.Attributes)" -match 'ReparsePoint')
    }

    # Whether a Node.js program starts and reports version 24 or newer.
    function Test-Node24([string]$Path) {
        try {
            $output = & $Path --version 2>$null
            if (-not $? -or $LASTEXITCODE -ne 0) { return $false }
        } catch {
            return $false
        }
        foreach ($outputLine in @($output)) {
            $version = "$outputLine".Trim()
            if ($version -match '^v(\d+)\.') {
                return ([int]$Matches[1] -ge 24)
            }
        }
        return $false
    }

    function Get-Sha256([string]$Path) {
        try {
            return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash
        } catch {
            # Constrained Language Mode blocks Get-FileHash in Windows PowerShell 5.1.
            $lines = & "$env:SystemRoot\System32\certutil.exe" -hashfile $Path SHA256
            if (-not $? -or $LASTEXITCODE -ne 0) { return $null }
            return ($lines | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^[0-9a-f]{64}$' } | Select-Object -First 1)
        }
    }

    function New-TempFolder([string]$Parent, [string]$Prefix) {
        $folder = Join-Path $Parent ($Prefix + $PID + '-' + (Get-Random -Minimum 100000 -Maximum 999999))
        New-Item -ItemType Directory -Path $folder -ErrorAction Stop | Out-Null
        return $folder
    }

    # Seconds since the file was written, or $null when it has just gone: Windows then gives it a date in the year 1601.
    function Get-FileAge([string]$Path) {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        if (-not $item) { return $null }
        $written = $item.LastWriteTimeUtc
        if ($written.Year -lt 1980) { return $null }
        return ((Get-Date).ToUniversalTime() - $written).TotalSeconds
    }

    # Whether an installer that is gone left this lock.
    function Test-OldLock([string]$Path) {
        try {
            $owner = "$(Get-Content -LiteralPath $Path -TotalCount 1 -ErrorAction Stop)".Trim()
            $age = Get-FileAge $Path
            if ($null -eq $age) { return $false }
            if ($owner -match '^\d{1,9}$' -and [int]$owner -gt 0) {
                $isGone = -not (Get-Process -Id ([int]$owner) -ErrorAction SilentlyContinue)
            } else {
                $isGone = $age -ge 5
            }
            if (-not $isGone -and $age -le 900) { return $false }
            # The owner can finish during these checks, and the next installer's lock is here then. That one is not old.
            return "$(Get-Content -LiteralPath $Path -TotalCount 1 -ErrorAction Stop)".Trim() -eq $owner
        } catch {
            return $false
        }
    }

    # Puts a checked copy of the archive's contents in $Folder.
    function Expand-Download([string]$What, [string]$Url, [string]$LocalArchive, [string]$Sha256, [string]$Folder) {
        $file = $Url -replace '^.*/', ''
        $archive = Join-Path $Folder $file
        if ($LocalArchive) {
            if (-not (Test-Path -LiteralPath $LocalArchive -PathType Leaf)) {
                throw "The local $What archive was not found. Check the path in AGENT_HUB_NODE_ARCHIVE or AGENT_HUB_PAYLOAD_ARCHIVE, or clear the variable, then run the installer again."
            }
            Copy-Item -LiteralPath $LocalArchive -Destination $archive -ErrorAction Stop
        } else {
            Write-Note "Downloading $What..."
            $downloaded = $false
            for ($attempt = 0; $attempt -lt 2; $attempt++) {
                try {
                    # In Windows PowerShell 5.1 and 7, -TimeoutSec limits only the wait for the answer, not the whole download.
                    Invoke-WebRequest -Uri $Url -OutFile $archive -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop
                    $downloaded = $true
                    break
                } catch {
                    # A failed download can leave part of the file behind, so it is removed before the next try.
                    Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
                }
            }
            if (-not $downloaded) {
                throw "Could not download $What. Check your internet connection and proxy settings, then run the installer again."
            }
        }
        Write-Note "Checking $What..."
        if ((Get-Sha256 $archive) -ne $Sha256) {
            throw "The $What download checksum did not match. Check your internet connection or proxy, then run the installer again."
        }
        # A relative name keeps unusual characters in the user's folder name away from tar.
        $tarOk = $false
        Push-Location -LiteralPath $Folder -ErrorAction Stop
        try {
            & "$env:SystemRoot\System32\tar.exe" -xf $file | Out-Null
            $tarOk = $? -and ($LASTEXITCODE -eq 0)
        } finally {
            Pop-Location
        }
        if (-not $tarOk) {
            throw "Could not unpack $What. Check free disk space, then run the installer again."
        }
        Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
    }

    function Install-Runtime([string]$RuntimeRoot, [string]$FinalFolder, [string]$Url, [string]$Sha256) {
        $complete = Join-Path $FinalFolder '.complete'
        $isReady = {
            if (-not (Test-Path -LiteralPath (Join-Path $FinalFolder 'node.exe') -PathType Leaf)) { return $false }
            if (-not (Test-Path -LiteralPath $complete -PathType Leaf)) { return $false }
            $recorded = Get-Content -LiteralPath $complete -TotalCount 1 -ErrorAction SilentlyContinue
            return ($null -ne $recorded) -and ("$recorded".Trim() -eq $Sha256)
        }
        if (& $isReady) { return }
        New-Item -ItemType Directory -Path $RuntimeRoot -Force -ErrorAction Stop | Out-Null
        $lockFile = Join-Path $RuntimeRoot '.install.lock'
        $clearFile = "$lockFile.clear"
        $ownsLock = $false
        $waited = 0
        $refused = 0
        $announced = $false
        while (-not $ownsLock) {
            if (& $isReady) { return }
            if (Test-Link $lockFile) {
                throw 'The Agent Hub runtime folder is a link. Remove the link and run the installer again.'
            }
            try {
                New-Item -ItemType File -Path $lockFile -Value "$PID" -ErrorAction Stop | Out-Null
                $ownsLock = $true
                break
            } catch {
                if (-not (Test-Path -LiteralPath $lockFile)) {
                    # Its owner may have removed it just now. After a second, it is the folder that refuses the file.
                    if ($refused -ge 10) { throw }
                    $refused++
                    Start-Sleep -Milliseconds 100
                    continue
                }
            }
            $refused = 0
            if ($waited -lt 600 -and (Test-OldLock $lockFile)) {
                $waited++
                # Only the holder of a second file may remove an old lock, after another look at it. Two installers could
                # otherwise see the same old lock, and the slower one would remove the new lock of the faster one.
                try {
                    New-Item -ItemType File -Path $clearFile -ErrorAction Stop | Out-Null
                } catch {
                    # One that is over a minute old was left by an installer that was stopped right here.
                    $clearAge = Get-FileAge $clearFile
                    if ($null -ne $clearAge -and $clearAge -gt 60) {
                        Remove-Item -LiteralPath $clearFile -Force -ErrorAction SilentlyContinue
                    }
                    Start-Sleep -Milliseconds 500
                    continue
                }
                try {
                    if (Test-OldLock $lockFile) {
                        Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
                    }
                } finally {
                    Remove-Item -LiteralPath $clearFile -Force -ErrorAction SilentlyContinue
                }
                continue
            }
            if ($waited -ge 600) {
                throw "Another Agent Hub installer is installing Node.js. Wait for it to finish and run the installer again. If no other installer is open, delete $lockFile first."
            }
            if (-not $announced) { Write-Note 'Waiting for another Agent Hub installer to finish...' }
            $announced = $true
            $waited++
            Start-Sleep -Milliseconds 500
        }
        $temporary = $null
        try {
            if (& $isReady) { return }
            # Only the lock owner writes here, so any leftover .tmp-* folders came from a killed installer.
            foreach ($leftover in (Get-ChildItem -LiteralPath $RuntimeRoot -Directory -Force -ErrorAction SilentlyContinue)) {
                if ($leftover.Name -like '.tmp-*') {
                    Remove-Item -LiteralPath $leftover.FullName -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
            $temporary = New-TempFolder $RuntimeRoot '.tmp-'
            Expand-Download 'Node.js' $Url $env:AGENT_HUB_NODE_ARCHIVE $Sha256 $temporary
            $name = Split-Path -Leaf $FinalFolder
            $unpacked = Join-Path $temporary $name
            if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'node.exe') -PathType Leaf)) {
                throw 'The Node.js archive is damaged. Delete the .agent-hub runtime folder and run the installer again.'
            }
            Set-Content -LiteralPath (Join-Path $unpacked '.complete') -Value $Sha256 -Encoding ASCII -ErrorAction Stop
            if (& $isReady) { return }
            if (Test-Path -LiteralPath $FinalFolder) {
                Remove-Item -LiteralPath $FinalFolder -Recurse -Force -ErrorAction Stop
            }
            try {
                Move-Item -LiteralPath $unpacked -Destination $FinalFolder -ErrorAction Stop
            } catch {
                if (& $isReady) { return }
                throw
            }
            # Another installer without locking may have finished first; Move-Item then puts this copy inside that one.
            $nested = Join-Path $FinalFolder $name
            if (Test-Path -LiteralPath $nested) {
                Remove-Item -LiteralPath $nested -Recurse -Force -ErrorAction SilentlyContinue
            }
        } finally {
            if ($temporary) {
                Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
            }
            if ($ownsLock) {
                $owner = Get-Content -LiteralPath $lockFile -TotalCount 1 -ErrorAction SilentlyContinue
                if ($null -ne $owner -and "$owner".Trim() -eq "$PID") {
                    Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
                }
            }
        }
        if (-not (& $isReady)) {
            throw 'Could not install Node.js. Close Agent Hub, check free disk space, then run the installer again.'
        }
    }

    try {
        $architecture = $env:PROCESSOR_ARCHITEW6432
        if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
        if ($architecture -eq 'AMD64') {
            $nodeFile = '__NODE_X64_FILE__'
            $nodeSha = '__NODE_X64_SHA256__'
        } elseif ($architecture -eq 'ARM64') {
            $nodeFile = '__NODE_ARM64_FILE__'
            $nodeSha = '__NODE_ARM64_SHA256__'
        } else {
            throw "Agent Hub needs 64-bit x64 or ARM64 Windows. This computer reports $architecture."
        }
        if (-not $env:USERPROFILE -or -not $env:TEMP) {
            throw 'Cannot find your home or temporary folder. Check the USERPROFILE and TEMP variables, then run the installer again.'
        }
        $hubFolder = Join-Path $env:USERPROFILE '.agent-hub'
        $runtimeRoot = Join-Path $hubFolder 'runtime'
        $runtimeFolder = Join-Path $runtimeRoot ($nodeFile -replace '\.zip$', '')
        $node = $null
        if ($env:AGENT_HUB_NODE) {
            $customNode = "$env:AGENT_HUB_NODE"
            if (-not (Split-Path -IsAbsolute $customNode) -or -not (Test-Path -LiteralPath $customNode -PathType Leaf)) {
                throw 'The Node path in AGENT_HUB_NODE was not found. Set it to Node.js 24 or newer, or clear it and run the installer again.'
            }
            if (-not (Test-Node24 $customNode)) {
                throw 'The Node.js in AGENT_HUB_NODE is too old or does not start. Set it to Node.js 24 or newer, or clear it and run the installer again.'
            }
            $node = $customNode
        }
        if (Test-Link $hubFolder) {
            throw 'The Agent Hub runtime folder is a link. Remove the link and run the installer again.'
        }
        if (-not $node) {
            foreach ($folder in $runtimeRoot, $runtimeFolder) {
                if (Test-Link $folder) {
                    throw 'The Agent Hub runtime folder is a link. Remove the link and run the installer again.'
                }
            }
            Install-Runtime $runtimeRoot $runtimeFolder "https://nodejs.org/dist/v__NODE_VERSION__/$nodeFile" $nodeSha
            $node = Join-Path $runtimeFolder 'node.exe'
        }

        $temporary = New-TempFolder $env:TEMP 'agenthub-'
        try {
            $payloadUrl = 'https://github.com/when27/agent-hub/releases/download/v__VERSION__/AgentHub-Windows.tar.gz'
            Expand-Download 'Agent Hub' $payloadUrl $env:AGENT_HUB_PAYLOAD_ARCHIVE '__PAYLOAD_SHA256__' $temporary
            Write-Note 'Installing Agent Hub...'
            $payload = Join-Path $temporary 'payload'
            & $node (Join-Path $payload 'bootstrap.mjs') --payload (Join-Path $payload 'agent-hub.json.gz') |
                ForEach-Object { Write-Note "$_" }
            $bootstrapOk = $?
            if (-not $bootstrapOk -or $LASTEXITCODE -ne 0) {
                throw 'Agent Hub could not be installed. Follow the message above, then run the installer again.'
            }
        } finally {
            Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
        }

        $appFolder = Join-Path $hubFolder 'app'
        $updater = Join-Path $appFolder 'bin\updater.js'
        if (-not (Test-Path -LiteralPath $updater -PathType Leaf)) {
            throw 'Agent Hub is not installed correctly. Run the installer again.'
        }
        if ($Arguments.Count -eq 0) {
            Start-Process -FilePath $node -ArgumentList ('"' + $updater + '" gui') -WorkingDirectory $appFolder -WindowStyle Hidden -ErrorAction Stop
            Write-Note 'Agent Hub is opening in your browser. Finish the setup there.'
        } else {
            & $node $updater @Arguments
            $managerOk = $?
            if (-not $managerOk -and $LASTEXITCODE -eq 0) {
                $exitCode = 1
            } else {
                $exitCode = $LASTEXITCODE
            }
        }
    } catch {
        $exitCode = 1
        $message = $_.Exception.Message
        if ($jsonOutput) {
            Write-Error -Message $message
        } else {
            Write-Host $message -ForegroundColor Red
        }
    }
    if ($ScriptFile) { exit $exitCode }
} $PSCommandPath $args
