<#
.SYNOPSIS
Install or uninstall Windows toolbox utilities (currently: caps-lang).

.DESCRIPTION
Installs caps-lang.exe into %LOCALAPPDATA%\toolbox\caps-lang.exe, backs up any
legacy Startup capslang.exe, registers autostart (elevated logon Scheduled Task
when Administrator, or HKCU Run fallback otherwise), and launches caps-lang.
#>
[CmdletBinding()]
param(
    [string]$BinaryPath,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'toolbox'),
    [switch]$Uninstall,
    [switch]$NoStart,
    [Alias('h')]
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TaskName = 'ToolboxCapsLang'
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunValueName = 'ToolboxCapsLang'

function Show-Usage {
    @'
win/install.ps1 - install or uninstall Windows toolbox tools (caps-lang)

Usage:
  .\install.ps1 [options]

Options:
  -BinaryPath PATH   Use a prebuilt caps-lang.exe instead of locating/building one
  -InstallDir DIR    Install directory (default: %LOCALAPPDATA%\toolbox)
  -Uninstall         Stop caps-lang, remove autostart entries, and delete binary
  -NoStart           Install and register autostart without launching immediately
  -Help, -h, --help  Show this help and exit

Autostart:
  - When run elevated (Administrator): registers a Scheduled Task
    ("ToolboxCapsLang") at logon with RunLevel Highest so WH_KEYBOARD_LL also
    works when an Administrator window has focus.
  - When run non-elevated: registers an HKCU Run entry as a fallback.

Legacy migration:
  - Stops any running legacy capslang process and moves any Startup capslang.exe
    to %USERPROFILE%\capslang.exe.bak (never deleted).
'@ | Write-Output
}

foreach ($arg in $ExtraArgs) {
    if ($arg -eq '--help' -or $arg -eq '-help' -or $arg -eq '/?' -or $arg -eq '-?') {
        Show-Usage
        exit 0
    }
    elseif ($arg -eq '--uninstall') {
        $Uninstall = $true
    }
    elseif ($arg -eq '--no-start') {
        $NoStart = $true
    }
    else {
        Write-Error "install.ps1: unknown argument '$arg'. Run with -Help for usage."
        exit 2
    }
}

if ($Help) {
    Show-Usage
    exit 0
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Stop-CapsLangProcesses {
    param([string]$InstalledExe)

    if ($InstalledExe -and (Test-Path -LiteralPath $InstalledExe)) {
        try {
            & $InstalledExe --stop 2>$null | Out-Null
        }
        catch {
            # Best effort; cross-session stop falls through to Stop-Process below.
        }
    }

    foreach ($procName in @('caps-lang', 'capslang')) {
        $procs = @(Get-Process -Name $procName -ErrorAction SilentlyContinue)
        if ($procs.Count -gt 0) {
            Write-Output "Stopping running $procName process(es)..."
            $procs | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    }
}

function Remove-Autostart {
    param([bool]$IsAdmin)

    $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -ne $existingTask) {
        if ($IsAdmin) {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            Write-Output "Removed Scheduled Task '$TaskName'."
        }
        else {
            Write-Warning "Scheduled Task '$TaskName' exists; re-run as Administrator to remove it."
        }
    }

    if (Test-Path -LiteralPath $RunRegPath) {
        $prop = Get-ItemProperty -Path $RunRegPath -Name $RunValueName -ErrorAction SilentlyContinue
        if ($null -ne $prop) {
            Remove-ItemProperty -Path $RunRegPath -Name $RunValueName -ErrorAction SilentlyContinue
            Write-Output "Removed HKCU Run entry '$RunValueName'."
        }
    }
}

function Resolve-CapsLangBinary {
    if ($BinaryPath) {
        $resolved = (Resolve-Path -LiteralPath $BinaryPath).Path
        return $resolved
    }

    $candidates = @(
        (Join-Path $PSScriptRoot 'capslang\target\x86_64-pc-windows-msvc\release\caps-lang.exe'),
        (Join-Path $PSScriptRoot 'capslang\target\release\caps-lang.exe'),
        (Join-Path $PSScriptRoot 'caps-lang.exe')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }

    $manifest = Join-Path $PSScriptRoot 'capslang\Cargo.toml'
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if ($cargo -and (Test-Path -LiteralPath $manifest)) {
        Write-Output "Building caps-lang from source with cargo..."
        & $cargo.Source build --release --manifest-path $manifest
        if ($LASTEXITCODE -ne 0) {
            throw "cargo build failed with exit code $LASTEXITCODE"
        }
        $built = Join-Path $PSScriptRoot 'capslang\target\release\caps-lang.exe'
        if (Test-Path -LiteralPath $built) {
            return (Resolve-Path -LiteralPath $built).Path
        }
    }

    throw "Could not find caps-lang.exe. Pass -BinaryPath <path> or build win\capslang with cargo first."
}

function Backup-LegacyStartupCapsLang {
    $legacyPaths = @(
        (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\Startup\capslang.exe'),
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\capslang.exe')
    )

    foreach ($legacy in $legacyPaths) {
        if (-not (Test-Path -LiteralPath $legacy)) {
            continue
        }

        $backup = Join-Path $env:USERPROFILE 'capslang.exe.bak'
        if (Test-Path -LiteralPath $backup) {
            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $backup = Join-Path $env:USERPROFILE "capslang.exe.$stamp.bak"
        }

        try {
            Move-Item -LiteralPath $legacy -Destination $backup -ErrorAction Stop
            Write-Output "Backed up legacy '$legacy' -> '$backup'."
        }
        catch {
            Write-Warning "Could not move legacy '$legacy' (elevation may be required): $($_.Exception.Message)"
        }
    }
}

$isAdmin = Test-IsAdministrator
$targetExe = Join-Path $InstallDir 'caps-lang.exe'

if ($Uninstall) {
    Stop-CapsLangProcesses -InstalledExe $targetExe
    Remove-Autostart -IsAdmin $isAdmin
    if (Test-Path -LiteralPath $targetExe) {
        Remove-Item -LiteralPath $targetExe -Force
        Write-Output "Removed '$targetExe'."
    }
    if ((Test-Path -LiteralPath $InstallDir) -and (@(Get-ChildItem -LiteralPath $InstallDir -Force).Count -eq 0)) {
        Remove-Item -LiteralPath $InstallDir -Force
        Write-Output "Removed empty directory '$InstallDir'."
    }
    Write-Output "Uninstall complete."
    exit 0
}

$sourceExe = Resolve-CapsLangBinary
Write-Output "Using binary: $sourceExe"

Stop-CapsLangProcesses -InstalledExe $targetExe
Backup-LegacyStartupCapsLang

if (-not (Test-Path -LiteralPath $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

$samePath = $false
if (Test-Path -LiteralPath $targetExe) {
    $samePath = ([IO.Path]::GetFullPath($sourceExe) -ieq [IO.Path]::GetFullPath($targetExe))
}
if (-not $samePath) {
    Copy-Item -LiteralPath $sourceExe -Destination $targetExe -Force
}
Write-Output "Installed '$targetExe'."

$usedScheduledTask = $false
if ($isAdmin) {
    # Clean up any prior HKCU Run fallback so it is not started twice.
    if (Test-Path -LiteralPath $RunRegPath) {
        $prop = Get-ItemProperty -Path $RunRegPath -Name $RunValueName -ErrorAction SilentlyContinue
        if ($null -ne $prop) {
            Remove-ItemProperty -Path $RunRegPath -Name $RunValueName -ErrorAction SilentlyContinue
        }
    }

    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute $targetExe
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description 'Switch keyboard layout on CapsLock (Shift+CapsLock for real CapsLock)' `
        -Force | Out-Null

    $usedScheduledTask = $true
    Write-Output "Registered elevated Scheduled Task '$TaskName' for $currentUser."
}
else {
    if (-not (Test-Path -LiteralPath $RunRegPath)) {
        New-Item -Path $RunRegPath -Force | Out-Null
    }
    Set-ItemProperty -Path $RunRegPath -Name $RunValueName -Value "`"$targetExe`""
    Write-Output "Registered HKCU Run entry '$RunValueName'."
    Write-Output "Tip: re-run elevated (Administrator) to register a Highest-privilege logon task so CapsLock also works in Administrator windows."
}

if (-not $NoStart) {
    if ($usedScheduledTask) {
        Start-ScheduledTask -TaskName $TaskName
    }
    else {
        Start-Process -FilePath $targetExe -WindowStyle Hidden
    }

    Start-Sleep -Milliseconds 500
    $running = @(Get-Process -Name 'caps-lang' -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
        foreach ($p in $running) {
            Write-Output "Started caps-lang (pid $($p.Id), session $($p.SessionId))."
        }
    }
    else {
        Write-Warning "caps-lang was launched but no running process was detected yet (may require an active desktop session)."
    }
}

Write-Output "Install complete."
