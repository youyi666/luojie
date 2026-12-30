# Exercise the compiled EXEs. All shortcuts, configuration and HKCU values
# live in a new test namespace. No browser, startup task or real proxy.
param([Parameter(Mandatory)][string]$Old,[Parameter(Mandatory)][string]$New)
$ErrorActionPreference='Stop'
$Old=(Resolve-Path -LiteralPath $Old).Path
$New=(Resolve-Path -LiteralPath $New).Path
$asset=Split-Path -Leaf $New
$feed=Join-Path (Split-Path -Parent $New) 'luojie-win-x64.json'
$env:LUOJIE_INSTALL_TEST=[guid]::NewGuid().ToString('N')
$name="LuoJieLab-$env:LUOJIE_INSTALL_TEST"
$folder=Join-Path ([IO.Path]::GetTempPath()) $name
$base="$folder\LuoJieDesktop"
$app="$base\app"
$reg="HKCU:\Software\$name"
$entry="$reg\Uninstall\LuoJieDesktop"
$manager="$base\Manager.ps1"
$shell=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$manifest="$base\updates\luojie-win-x64.json"
function Assert-Test($Condition,$Label) {
    if (!$Condition) { throw "FAILED: $Label ($folder)" }
    Write-Output "PASS $Label"
}
function Start-SetupTest($Installer) {
    $worker=Start-Process -FilePath $Installer -ArgumentList '--quiet' -WindowStyle Hidden -Wait -PassThru
    if ($worker.ExitCode) {
        if (Test-Path "$base\install-error.txt") { Write-Output ([IO.File]::ReadAllText("$base\install-error.txt")) }
        throw "Setup failed $folder"
    }
}
function Invoke-Management($Mode,[switch]$ExpectFailure) {
    $worker=Start-Process -FilePath $shell -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $manager + '" -Action '+$Mode+' -Quiet') -WindowStyle Hidden -PassThru -Wait -RedirectStandardError "$folder\last.log"
    if (($worker.ExitCode -ne 0) -ne $ExpectFailure.IsPresent) {
        Get-Content "$folder\last.log"
        if (Test-Path "$base\install-error.txt") { Write-Output ([IO.File]::ReadAllText("$base\install-error.txt")) }
        throw "Unexpected $Mode exit $($worker.ExitCode) at $folder"
    }
}
function Read-Version { return (Get-ItemProperty $entry).DisplayVersion }
function Read-Update { return ([IO.File]::ReadAllText("$base\client-update.json") | ConvertFrom-Json).state }
function Test-Config {
    Push-Location $app
    try {
        & .\bin\node.exe -e "const s=require('./src/settings.cjs');if(s.loadSettings().mixedPort!==18329 || !s.readJson(s.PATHS.subscriptions)[0].url.startsWith('https://example.invalid/'))process.exit(1);"
        Assert-Test ($LASTEXITCODE -eq 0) 'settings and encrypted subscription still readable'
    } finally { Pop-Location }
}
Write-Output "Test folder $folder"
Start-SetupTest $Old
$before=Read-Version
Assert-Test ((Get-ChildItem -LiteralPath $folder -Filter '*.lnk').Count -eq 4 -and (Get-ItemProperty "$reg\Run").LuoJieClientUpdate) 'registered shortcuts, update and uninstall'
Push-Location $app
try {
    & .\bin\node.exe -e "const s=require('./src/settings.cjs');s.loadSettings();s.saveSettings({mixedPort:18329});s.writeJson(s.PATHS.subscriptions,[{id:'one',enabled:false,kind:'url',url:'https://example.invalid/'+require('crypto').randomUUID()}]);"
    if ($LASTEXITCODE) { throw 'Fixture failed' }
} finally { Pop-Location }
$original=(Get-FileHash "$app\data\subscriptions.json").Hash
$bad=[IO.File]::ReadAllText($feed) | ConvertFrom-Json
$bad.payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{}'))
[IO.File]::WriteAllText($manifest,($bad | ConvertTo-Json -Compress))
Invoke-Management Auto -ExpectFailure
Assert-Test ((Read-Update) -eq 'failed' -and (Read-Version) -eq $before) 'reject wrong signature'
[IO.File]::Copy($feed,$manifest,$true)
[IO.File]::WriteAllText("$base\updates\$asset",'truncated')
Invoke-Management Auto -ExpectFailure
Assert-Test ((Read-Version) -eq $before -and !(Test-Path "$base\download\luojie-win-x64.json")) 'reject damaged installer'
[IO.File]::Copy($New,"$base\updates\$asset",$true)
# Hold the actual packaged runtime open. Even with no recovery snapshots the
# updater must stage the file without terminating this process.
$busy=Start-Process -FilePath "$app\bin\node.exe" -ArgumentList '-e "setTimeout(()=>{},90000)"' -WorkingDirectory $app -WindowStyle Hidden -PassThru
try {
    Invoke-Management Auto
    Assert-Test (!$busy.HasExited -and (Read-Update) -eq 'pending' -and (Read-Version) -eq $before) 'running client keeps its process and files'
} finally {
    if (!$busy.HasExited -and $busy.Path -eq "$app\bin\node.exe") { $busy.Kill(); [void]$busy.WaitForExit(5000) }
}
$snapshot="$app\data\state\application-proxy.json"
[IO.Directory]::CreateDirectory((Split-Path -Parent $snapshot)) | Out-Null
[IO.File]::WriteAllText($snapshot,'{"applied":true}')
Invoke-Management Auto
Assert-Test ((Read-Update) -eq 'pending' -and (Read-Version) -eq $before) 'stage without interrupting proxy'
Invoke-Management Uninstall -ExpectFailure
Assert-Test (Test-Path $snapshot) 'refuse uninstall before recovery'
[IO.File]::Delete($snapshot)
# Force an error after the directory swap. A foreign shortcut must survive.
$link=(Get-ChildItem $folder -Filter '* - *.lnk')[0].FullName
$originalLink=[IO.File]::ReadAllBytes($link)
$foreign=(Get-ChildItem $folder -Filter '* - *.lnk')[1]
[IO.File]::Copy($foreign.FullName,$link,$true)
Invoke-Management Pending -ExpectFailure
Assert-Test ((Read-Version) -eq $before -and (Get-Content "$app\portable.json" -Raw | ConvertFrom-Json).version -eq $before) 'rollback after integration failure'
Test-Config
[IO.File]::WriteAllBytes($link,$originalLink)
# Retry the verified cached image while Windows still holds a read handle to it.
[IO.File]::Delete("$base\updates\$asset")
$cached=(Get-ChildItem "$base\download" -Filter '*.exe')[0].FullName
$handle=[IO.File]::Open($cached,'Open','Read','Read')
try { Invoke-Management Auto } finally { $handle.Dispose() }
$after=Read-Version
Assert-Test ([version]$after -gt [version]$before -and (Read-Update) -eq 'installed') 'signed automatic upgrade'
Test-Config
$oldAttempt=Start-Process -FilePath $Old -ArgumentList '--quiet' -WindowStyle Hidden -Wait -PassThru
Assert-Test ($oldAttempt.ExitCode -ne 0 -and (Read-Version) -eq $after) 'reject downgrade'
Invoke-Management Auto
Assert-Test ((Read-Update) -eq 'current') 'no reinstall at equal version'
Invoke-Management Uninstall
Assert-Test (!(Test-Path $app) -and !(Test-Path $entry) -and !(Get-ItemProperty "$reg\Run").LuoJieClientUpdate -and !(Get-ChildItem $folder -Filter '*.lnk')) 'remove program, shortcuts and registration'
Assert-Test ((Get-FileHash "$base\saved-data\subscriptions.json").Hash -eq $original) 'preserve encrypted file byte for byte'
Start-SetupTest $New
Test-Config
# Verify one-click ApplyNow (shipped in $New's Manager.ps1) upgrades cleanly while a process and system proxy snapshot are active.
$newManagerBytes=[IO.File]::ReadAllBytes($manager)
Invoke-Management Uninstall
Remove-Item -LiteralPath "$base\saved-data" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
Start-SetupTest $Old
[IO.File]::WriteAllBytes($manager,$newManagerBytes)
Push-Location $app
try {
    & .\bin\node.exe -e "const s=require('./src/settings.cjs');s.loadSettings();s.saveSettings({mixedPort:18329});s.writeJson(s.PATHS.subscriptions,[{id:'one',enabled:false,kind:'url',url:'https://example.invalid/'+require('crypto').randomUUID()}]);"
    if ($LASTEXITCODE) { throw 'ApplyNow fixture failed' }
} finally { Pop-Location }
[IO.Directory]::CreateDirectory("$base\updates") | Out-Null
[IO.File]::Copy($feed,$manifest,$true)
[IO.File]::Copy($New,"$base\updates\$asset",$true)
$snapshot="$app\data\state\application-proxy.json"
[IO.Directory]::CreateDirectory((Split-Path -Parent $snapshot)) | Out-Null
[IO.File]::WriteAllText($snapshot,'{"applied":true}')
$liveWorker=Start-Process -FilePath "$app\bin\node.exe" -ArgumentList '-e "setTimeout(()=>{},90000)"' -WorkingDirectory $app -WindowStyle Hidden -PassThru
try {
    Invoke-Management ApplyNow
    Assert-Test ($liveWorker.HasExited -and (Read-Version) -eq $after -and (Read-Update) -eq 'installed') 'ApplyNow stops running client and upgrades in place'
    Assert-Test ((Test-Path $snapshot) -and ([IO.File]::ReadAllText($snapshot) | ConvertFrom-Json).applied) 'ApplyNow preserves active proxy snapshot'
    Test-Config
} finally {
    if (!$liveWorker.HasExited -and $liveWorker.Path -eq "$app\bin\node.exe") { $liveWorker.Kill(); [void]$liveWorker.WaitForExit(5000) }
}
[IO.File]::Delete($snapshot)
# Verify SilentUpdate upgrades cleanly without dialogs while a process and active proxy snapshot exist.
Invoke-Management Uninstall
Remove-Item -LiteralPath "$base\saved-data" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
Start-SetupTest $Old
[IO.File]::WriteAllBytes($manager,$newManagerBytes)
Push-Location $app
try {
    & .\bin\node.exe -e "const s=require('./src/settings.cjs');s.loadSettings();s.saveSettings({mixedPort:18329});s.writeJson(s.PATHS.subscriptions,[{id:'one',enabled:false,kind:'url',url:'https://example.invalid/'+require('crypto').randomUUID()}]);"
    if ($LASTEXITCODE) { throw 'SilentUpdate fixture failed' }
} finally { Pop-Location }
[IO.Directory]::CreateDirectory("$base\updates") | Out-Null
[IO.File]::Copy($feed,$manifest,$true)
[IO.File]::Copy($New,"$base\updates\$asset",$true)
[IO.Directory]::CreateDirectory((Split-Path -Parent $snapshot)) | Out-Null
[IO.File]::WriteAllText($snapshot,'{"applied":true}')
$silentWorker=Start-Process -FilePath "$app\bin\node.exe" -ArgumentList '-e "setTimeout(()=>{},90000)"' -WorkingDirectory $app -WindowStyle Hidden -PassThru
try {
    Invoke-Management SilentUpdate
    Assert-Test ($silentWorker.HasExited -and (Read-Version) -eq $after -and (Read-Update) -eq 'installed') 'SilentUpdate silently upgrades running client in place'
    Assert-Test ((Test-Path $snapshot) -and ([IO.File]::ReadAllText($snapshot) | ConvertFrom-Json).applied) 'SilentUpdate preserves active proxy snapshot'
    Test-Config
} finally {
    if (!$silentWorker.HasExited -and $silentWorker.Path -eq "$app\bin\node.exe") { $silentWorker.Kill(); [void]$silentWorker.WaitForExit(5000) }
}
[IO.File]::Delete($snapshot)
Invoke-Management Uninstall
if ($reg -eq "HKCU:\Software\$name" -and $name -match '^LuoJieLab-[0-9a-f]{32}$') { Remove-Item -LiteralPath $reg -Recurse }
if ((Resolve-Path -LiteralPath $folder).Path -eq (Join-Path ([IO.Path]::GetTempPath()) $name) -and $name -match '^LuoJieLab-[0-9a-f]{32}$') {
    [IO.Directory]::Delete($folder,$true)
}
