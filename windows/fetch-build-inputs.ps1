param([Parameter(Mandatory = $true)][string]$Destination)

$ErrorActionPreference = 'Stop'
$root = (New-Item -ItemType Directory -Force -Path $Destination).FullName
$engines = (New-Item -ItemType Directory -Force -Path (Join-Path $root 'engines')).FullName

function Download-Release([string]$Uri, [string]$Hash, [string]$Algorithm = 'SHA256') {
    $file = Join-Path $root ([IO.Path]::GetFileName($Uri))
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
        & curl.exe --fail --silent --show-error --location --retry 3 --output ($file + '.tmp') $Uri
        if ($LASTEXITCODE -ne 0) { throw "Download failed: $Uri" }
        [IO.File]::Move($file + '.tmp', $file, $true)
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm $Algorithm).Hash -ne $Hash) {
        throw "$Algorithm mismatch: $file"
    }
    return $file
}

function Expand-Release([string]$Url, [string]$Hash, [string]$Name) {
    $archive = Download-Release $Url $Hash
    $target = Join-Path $root $Name
    Expand-Archive -LiteralPath $archive -DestinationPath $target -Force
    return $target
}

$gh = 'https://github.com'
$xray = Expand-Release "$gh/XTLS/Xray-core/releases/download/v26.11.9/Xray-windows-64.zip" `
    '1262522266337b824f07beb8e1375786b437683b3890105469088f8e17e0a69d' 'xray'
$sing = Expand-Release "$gh/SagerNet/sing-box/releases/download/v1.14.4/sing-box-1.14.4-windows-amd64.zip" `
    '99185d75d314a07dbba4a130c8ad986cbeb629a07927975636b341ca61f991df' 'sing-box'
$trust = Expand-Release "$gh/TrustTunnel/TrustTunnelClient/releases/download/v1.3.0/trusttunnel_client-v1.3.0-windows-x86_64.zip" `
    '3c149e575fc3614cc184030b6a5188dc57f3d9c5cb91a264de6206d4416e5338' 'trusttunnel'
$mieru = Expand-Release "$gh/enfein/mieru/releases/download/v3.39.0/mieru_3.39.0_windows_amd64.zip" `
    'e753d403d0e0b684df47441c2e3f648c4d3b2b7075d2035fc7dd1cb2a1d7c35b' 'mieru'
$wintun = Expand-Release 'https://www.wintun.net/builds/wintun-0.14.1.zip' `
    '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51' 'wintun'
$electron = Expand-Release "$gh/electron/electron/releases/download/v45.5.0/electron-v45.5.0-win32-x64.zip" `
    '20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd' 'electron'
$dotnet = Download-Release 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.15/dotnet-runtime-10.0.15-win-x64.zip' `
    '06f0bedd59ae4ac722ada805a6d6bbf605bcdc790c71f59b7003878072902b5cde5dec8c40c0baa81192660d4748e9d79afdbdcb0c0ea9d6b821d0a044c4c6dd' 'SHA512'
Expand-Archive -LiteralPath $dotnet -DestinationPath (Join-Path $root 'dotnet') -Force

foreach ($file in @('xray.exe', 'geoip.dat', 'geosite.dat')) {
    Copy-Item -LiteralPath (Join-Path $xray $file) -Destination $engines
}
Copy-Item -LiteralPath (Join-Path $xray 'LICENSE') -Destination (Join-Path $engines 'LICENSE-Xray.txt')
$singRoot = Join-Path $sing 'sing-box-1.14.4-windows-amd64'
foreach ($file in @('sing-box.exe', 'libcronet.dll')) {
    Copy-Item -LiteralPath (Join-Path $singRoot $file) -Destination $engines
}
Copy-Item -LiteralPath (Join-Path $singRoot 'LICENSE') -Destination (Join-Path $engines 'LICENSE-sing-box.txt')
Copy-Item -LiteralPath (Join-Path $trust 'trusttunnel_client.exe') -Destination (Join-Path $engines 'trusttunnel.exe')
Copy-Item -LiteralPath (Join-Path $trust 'LICENSE.txt') -Destination (Join-Path $engines 'LICENSE-TrustTunnel.txt')
Copy-Item -LiteralPath (Join-Path $mieru 'mieru.exe') -Destination $engines
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'licenses/Mieru.txt') -Destination (Join-Path $engines 'LICENSE-Mieru.txt')
Copy-Item -LiteralPath (Join-Path $wintun 'wintun/bin/amd64/wintun.dll') -Destination $engines
Copy-Item -LiteralPath (Join-Path $wintun 'wintun/LICENSE.txt') -Destination (Join-Path $engines 'LICENSE-Wintun.txt')

$msi = Download-Release "$gh/amnezia-vpn/amneziawg-windows-client/releases/download/3.1.0/amneziawg-amd64-3.1.0.msi" `
    'a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b'
$awg = (New-Item -ItemType Directory -Path (Join-Path $engines 'amneziawg') -Force).FullName
$cabinet = Join-Path $root 'amneziawg.cab'
Add-Type -Path (Join-Path $PSScriptRoot 'ExtractMsiCabinet.cs')
[ExtractMsiCabinet]::Read($msi, $cabinet)
& (Join-Path $env:SystemRoot 'System32/expand.exe') $cabinet '-F:*' $awg | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Could not extract the AmneziaWG engine' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'licenses/AmneziaWG.txt') -Destination (Join-Path $awg 'LICENSE.txt')
foreach ($file in @('amneziawg.exe', 'awg.exe', 'wintun.dll')) {
    if (!(Test-Path -LiteralPath (Join-Path $awg $file) -PathType Leaf)) { throw "Missing AmneziaWG file: $file" }
}

Write-Host "Engines: $engines"
Write-Host "Electron: $electron"
