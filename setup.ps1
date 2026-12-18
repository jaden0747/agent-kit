[CmdletBinding()]
param(
  [switch]$EnsureNpmOnly,
  [switch]$NoDoctor,
  [string]$BinDirFile,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$KitArgs
)

$ErrorActionPreference = 'Stop'
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-App([string]$Name) {
  Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Refresh-EnvPath {
  $candidates = @()
  if ($env:AGENT_KIT_SKIP_REGISTRY_PATH -ne '1') {
    foreach ($varName in @('NVM_HOME', 'NVM_SYMLINK')) {
      $val = [Environment]::GetEnvironmentVariable($varName, 'User')
      if (-not $val) { $val = [Environment]::GetEnvironmentVariable($varName, 'Machine') }
      if ($val) { [Environment]::SetEnvironmentVariable($varName, $val, 'Process') }
    }

    foreach ($scope in @('User', 'Machine')) {
      $raw = [Environment]::GetEnvironmentVariable('Path', $scope)
      if ($raw) { $candidates += ($raw -split ';') }
    }
  }
  if ($env:PATH) { $candidates += ($env:PATH -split ';') }

  $nvmDirs = @()
  if ($env:LOCALAPPDATA) {
    $nvmRoot = Join-Path $env:LOCALAPPDATA 'Author Software\nvm'
    $nvmDirs += (Join-Path $nvmRoot '.nodejs')
    $nvmDirs += $nvmRoot
  }
  if ($env:NVM_SYMLINK) { $nvmDirs += $env:NVM_SYMLINK }
  if ($env:NVM_HOME) { $nvmDirs += $env:NVM_HOME }
  foreach ($dir in $nvmDirs) {
    if ($dir -and (Test-Path -LiteralPath $dir)) { $candidates += $dir }
  }

  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $merged = @()
  foreach ($entry in $candidates) {
    $clean = $entry.Trim().Trim('"')
    if ($clean -and $seen.Add($clean)) { $merged += $clean }
  }
  $env:PATH = $merged -join ';'
}

function Find-NvmExe {
  $cmd = Find-App 'nvm'
  if ($cmd) { return $cmd.Source }
  foreach ($dir in @($env:NVM_HOME, $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Author Software\nvm' }))) {
    if ($dir) {
      $exe = Join-Path $dir 'nvm.exe'
      if (Test-Path -LiteralPath $exe) { return $exe }
    }
  }
  return $null
}

$script:InstalledNvm = $false

function Ensure-Npm {
  if (Find-App 'npm') { return }

  Refresh-EnvPath
  if (Find-App 'npm') { return }

  $nvmExe = Find-NvmExe
  if (-not $nvmExe) {
    $winget = Find-App 'winget'
    if (-not $winget) {
      throw 'npm is not installed and winget was not found. Install NVM for Windows (https://nvm-windows.com) or Node.js 22.19+, then rerun setup.ps1.'
    }
    Write-Host 'npm not found; installing NVM for Windows via winget...'
    & $winget.Source install -e --id AuthorSoftware.NVMWindows --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
      throw "winget failed to install NVM for Windows (exit code $LASTEXITCODE)."
    }
    Refresh-EnvPath
    $nvmExe = Find-NvmExe
    if (-not $nvmExe) {
      throw 'NVM for Windows installed, but nvm.exe was not found on PATH. Reopen PowerShell and rerun setup.ps1.'
    }
    $script:InstalledNvm = $true
  }

  Write-Host 'Installing Node.js LTS (with npm) via nvm...'
  & $nvmExe install lts
  if ($LASTEXITCODE -ne 0) {
    throw "nvm install lts failed (exit code $LASTEXITCODE)."
  }
  & $nvmExe use lts
  if ($LASTEXITCODE -ne 0) {
    throw "nvm use lts failed (exit code $LASTEXITCODE)."
  }
  $script:InstalledNvm = $true

  Refresh-EnvPath
  if (-not (Find-App 'npm') -or -not (Find-App 'node')) {
    throw 'node and npm are still unavailable on PATH after nvm setup. Reopen PowerShell and rerun setup.ps1.'
  }
}

Ensure-Npm

if ($BinDirFile) {
  $npmCmd = Find-App 'npm'
  $npmDir = Split-Path -Parent $npmCmd.Source
  [System.IO.File]::WriteAllText($BinDirFile, $npmDir, [System.Text.UTF8Encoding]::new($false))
}

if ($EnsureNpmOnly) {
  exit 0
}

$nodeCmd = Find-App 'node'
if (-not $nodeCmd) {
  throw 'node is not available on PATH.'
}

$nodeArgs = @((Join-Path $RepoDir 'kit.mjs'))
if ($KitArgs -and $KitArgs.Count -gt 0) {
  if ($KitArgs[0].StartsWith('-')) {
    $nodeArgs += 'install'
  }
  $nodeArgs += $KitArgs
} else {
  $nodeArgs += 'install'
}
& $nodeCmd.Source @nodeArgs
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

if (-not $NoDoctor -and $nodeArgs.Count -ge 2 -and $nodeArgs[1] -eq 'install') {
  if (-not (Find-App 'pi')) {
    $npmCmd = Find-App 'npm'
    if ($npmCmd) {
      $npmPrefix = (& $npmCmd.Source prefix -g 2>$null | Select-Object -First 1)
      if ($npmPrefix) {
        $npmPrefix = $npmPrefix.Trim()
        if ($npmPrefix -and (Test-Path -LiteralPath $npmPrefix)) {
          $env:PATH = "$npmPrefix;$env:PATH"
        }
      }
    }
  }
  Write-Host ''
  & $nodeCmd.Source (Join-Path $RepoDir 'kit.mjs') 'doctor'
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}

if ($script:InstalledNvm) {
  Write-Host 'Note: Open a new PowerShell window to use nvm, node, and npm in future sessions.'
}
