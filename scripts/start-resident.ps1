param()
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$installed = Join-Path $env:LOCALAPPDATA 'LuoJieDesktop'
if ($projectRoot -eq (Join-Path $installed 'app') -and (Test-Path -LiteralPath "$installed\download\luojie-win-x64.json")) {
    # Apply an already verified download before the resident locks node.exe.
    # Never let a failed pending update block logon resident recovery.
    try {
        & "$PSHOME\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$installed\Manager.ps1" -Action Pending -Quiet
    } catch {
        # Manager.ps1 records update failure in client-update.json.
    }
}
$env:NODE_USE_ENV_PROXY = $null
$stateFile = Join-Path $projectRoot 'data\state\windows-integration.json'
$worker = Join-Path $projectRoot 'src\resident.cjs'
$state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $state.startup.applied) { exit 0 }
$nodePath = [string]$state.startup.nodePath
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw 'Configured Node executable is missing.' }
if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw 'Resident script is missing.' }
$quotedWorker = '"' + $worker + '"'
Start-Process -FilePath $nodePath -ArgumentList @($quotedWorker) -WorkingDirectory $projectRoot -WindowStyle Hidden | Out-Null

# Same login preference as the resident. No second Run entry or service.
$tray = Join-Path $projectRoot 'bin\LuoJie.Tray.exe'
if ([Environment]::UserInteractive -and (Test-Path -LiteralPath $tray -PathType Leaf)) {
    Start-Process -FilePath $tray -WorkingDirectory $projectRoot -WindowStyle Hidden | Out-Null
}
