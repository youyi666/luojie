# Legacy shortcut compatibility. No process termination or proxy changes.
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'launch-client.ps1')
