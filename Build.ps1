$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$common = @('/nologo', '/platform:x64', '/optimize+', '/codepage:65001', '/r:System.Web.Extensions.dll')
$desktopRefs = @('/r:System.Net.Http.dll', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', '/r:Microsoft.VisualBasic.dll')
$desktopFiles = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'src/desktop') -Filter '*.cs' -File |
    Select-Object -ExpandProperty FullName)
$icon = Join-Path $PSScriptRoot 'LinkPort.ico'
$desktop = Join-Path $PSScriptRoot 'LinkPort.exe'
$native = Join-Path $PSScriptRoot 'LinkPort.Native.exe'
$bridge = Join-Path $PSScriptRoot 'src/native/NativeBridge.cs'

& $csc @common @desktopRefs /target:winexe "/win32icon:$icon" "/out:$desktop" @desktopFiles
if ($LASTEXITCODE -ne 0) { throw 'LinkPort desktop build failed.' }
& $csc @common /target:exe "/out:$native" $bridge
if ($LASTEXITCODE -ne 0) { throw 'LinkPort native bridge build failed.' }
