param([ValidateSet('start','stop','panel')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($Action -ne 'panel' -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $scriptPath = $PSCommandPath
    Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + $scriptPath + '"'),'-Action',$Action)
    exit
}
$nodePath = if (Test-Path -LiteralPath (Join-Path $projectRoot 'portable.json')) {
    Join-Path $projectRoot 'bin\node.exe'
} else { (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
& $nodePath (Join-Path $PSScriptRoot 'computer-control.cjs') $Action
if ($LASTEXITCODE -ne 0) { throw 'Network change incomplete. Open the network assistant to review or restore.' }
