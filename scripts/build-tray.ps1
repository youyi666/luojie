# Windows PowerShell, .NET Framework 4.8. No runtime download or elevation.
param([switch]$AddShortcut)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$source = Join-Path $root 'desktop'
$bin = Join-Path $root 'bin'
[void][IO.Directory]::CreateDirectory($bin)
$temp = Join-Path $bin ('LuoJie.Tray.' + [Guid]::NewGuid().ToString('N') + '.exe')
$dest = Join-Path $bin 'LuoJie.Tray.exe'
$flags = @('/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',"/out:$temp",
    "/resource:$source\Tray.xaml,Tray.xaml",'/r:System.Net.Http.dll','/r:System.Drawing.dll',
    '/r:System.Web.Extensions.dll','/r:System.Windows.Forms.dll',"/r:$framework\WPF\WindowsBase.dll",
    "/r:$framework\WPF\PresentationFramework.dll","/r:$framework\WPF\PresentationCore.dll",
    '/r:System.Xaml.dll',"$source\Tray.cs","$source\PanelApi.cs","$source\ShellIcon.cs")
try {
    & (Join-Path $framework 'csc.exe') @flags
    if ($LASTEXITCODE -ne 0) { throw 'Tray compilation failed' }
    if (Test-Path -LiteralPath $dest) { [IO.File]::Replace($temp,$dest,"$dest.previous") }
    else { [IO.File]::Move($temp,$dest) }
    # Let users reopen the tray after exiting, without changing their login setting.
    $programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    if ($AddShortcut -and $programs) {
        $label = [string]::Concat([char]0x7edc,[char]0x9636,' - ',[char]0x6258,[char]0x76d8)
        $linkPath = Join-Path $programs ($label + '.lnk')
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($linkPath)
        if (!(Test-Path -LiteralPath $linkPath) -or $link.TargetPath -eq $dest) {
            $link.TargetPath = $dest
            $link.WorkingDirectory = $root
            $link.Description = 'LuoJie notification area'
            $link.Save()
        }
    }
    Write-Output $dest
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
