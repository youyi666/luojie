param([Parameter(Mandatory)][string]$Zip, [switch]$InitPublisher)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source = (Resolve-Path -LiteralPath $Zip).Path
$archive = [IO.Compression.ZipFile]::OpenRead($source)
try {
    $files = @($archive.Entries | Where-Object { $_.FullName.Replace('\','/') -ceq 'LuoJie/portable.json' })
    if ($files.Count -ne 1) { throw 'Expected one portable manifest' }
    $reader = [IO.StreamReader]::new($files[0].Open())
    try { $info = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
} finally { $archive.Dispose() }
$version = $info.version
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $info.revision -notmatch '^[a-f0-9]{40}$') { throw 'Invalid build metadata' }
$digest = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
$checksum = (Get-Content -LiteralPath "$source.sha256" -Raw).Split(' ')[0]
if ($checksum -ne $digest) { throw 'ZIP checksum mismatch' }
$name = "LuoJie-Setup-$version-x64.exe"
$out = Join-Path (Split-Path -Parent $source) "release-$version"
[void][IO.Directory]::CreateDirectory($out)
$exe = Join-Path $out $name
if (Test-Path -LiteralPath $exe) { throw "Release exists: $exe" }

# The private key remains in the publishing user's Windows key container.
$params = [Security.Cryptography.CspParameters]::new(24)
$params.KeyContainerName = 'LuoJie.ClientRelease.v1'
$params.Flags = if ($InitPublisher) { 'UseNonExportableKey' } else { 'UseExistingKey' }
$rsa = [Security.Cryptography.RSACryptoServiceProvider]::new(3072,$params)
$rsa.PersistKeyInCsp = $true
$stage = Join-Path ([IO.Path]::GetTempPath()) ('LuoJieSign-'+[guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
try {
    $key = $rsa.ToXmlString($false)
    $pin = Join-Path $PSScriptRoot 'publisher.xml'
    if ($InitPublisher -and !(Test-Path -LiteralPath $pin)) { [IO.File]::WriteAllText($pin,$key) }
    if ([IO.File]::ReadAllText($pin) -cne $key) { throw 'Publisher key differs from the trusted release key' }
    $manager = Join-Path $stage 'Manager.ps1'
    $template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Manager.ps1'))
    [IO.File]::WriteAllText($manager,$template.Replace('@KEY@',$key).Replace('@VERSION@',$version).Replace('@DIGEST@',$digest),[Text.UTF8Encoding]::new($true))
    $png=[IO.File]::ReadAllBytes((Join-Path $PSScriptRoot '..\ui\brand\icon-192.png'))
    $writer=[IO.BinaryWriter]::new([IO.File]::Create("$stage\LuoJie.ico"))
    try {
        $writer.Write([byte[]](0,0,1,0,1,0,192,192,0,0,1,0,32,0))
        $writer.Write([int]$png.Length)
        $writer.Write([int]22)
        $writer.Write($png)
    } finally { $writer.Dispose() }
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/win32icon:$stage\LuoJie.ico" "/resource:$source,client.zip" "/resource:$manager,Manager.ps1" "/resource:$stage\LuoJie.ico,LuoJie.ico" "/out:$stage\$name" "$PSScriptRoot\Setup.cs"
    if ($LASTEXITCODE) { throw 'Setup build failed' }
    $sha = (Get-FileHash -LiteralPath "$stage\$name" -Algorithm SHA256).Hash
    $release = [ordered]@{ product='LuoJie-win-x64'; version=$version; sha256=$sha; size=(Get-Item -LiteralPath "$stage\$name").Length }
    $payload = [Text.Encoding]::UTF8.GetBytes(($release | ConvertTo-Json -Compress))
    $signature = $rsa.SignData($payload,'SHA256')
    $envelope = @{ payload=[Convert]::ToBase64String($payload); signature=[Convert]::ToBase64String($signature) }
    [IO.File]::WriteAllText("$exe.sha256","$sha  $name")
    [IO.File]::Move("$stage\$name",$exe)
    [IO.File]::WriteAllText("$out\luojie-win-x64.json",($envelope | ConvertTo-Json -Compress))
    Write-Output $exe
} finally {
    $rsa.Dispose()
    [IO.File]::Delete("$stage\LuoJie.ico")
    if (Test-Path -LiteralPath "$stage\Manager.ps1") { [IO.File]::Delete("$stage\Manager.ps1") }
    if (Test-Path -LiteralPath "$stage\$name") { [IO.File]::Delete("$stage\$name") }
    [IO.Directory]::Delete($stage)
}
