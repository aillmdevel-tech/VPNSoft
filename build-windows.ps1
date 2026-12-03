param(
    [Parameter(Mandatory = $true)][string]$Engines,
    [Parameter(Mandatory = $true)][string]$OutputDir,
    [string]$ElectronRuntime,
    [string]$DotnetRuntime
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$engineRoot = (Resolve-Path -LiteralPath $Engines).Path
$out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
if (Test-Path -LiteralPath $out) {
    throw 'Choose a fresh Windows output directory'
}

foreach ($name in @('xray.exe', 'geoip.dat', 'geosite.dat', 'sing-box.exe', 'libcronet.dll', 'trusttunnel.exe')) {
    if (!(Test-Path -LiteralPath (Join-Path $engineRoot $name) -PathType Leaf)) {
        throw "Missing Windows engine file $name"
    }
}

if ($ElectronRuntime) {
    $runtime = (Resolve-Path -LiteralPath $ElectronRuntime).Path
    if (!(Test-Path -LiteralPath (Join-Path $engineRoot 'wintun.dll') -PathType Leaf)) {
        throw 'The Windows desktop TUN adapter requires wintun.dll'
    }
    if (!(Test-Path -LiteralPath (Join-Path $runtime 'electron.exe') -PathType Leaf)) {
        throw 'Missing Electron Windows x64 distribution'
    }
    if ($DotnetRuntime -and !(Test-Path -LiteralPath (Join-Path $DotnetRuntime 'dotnet.exe') -PathType Leaf)) {
        throw 'Missing .NET Windows x64 runtime'
    }
}
New-Item -ItemType Directory -Path $out | Out-Null
$payload = $out
if ($ElectronRuntime) {
    Copy-Item -Path (Join-Path $runtime '*') -Destination $out -Recurse
    Rename-Item -LiteralPath (Join-Path $out 'electron.exe') -NewName 'VPNSoft.exe'
    if ($DotnetRuntime) {
        Copy-Item -LiteralPath (Resolve-Path -LiteralPath $DotnetRuntime).Path -Destination (Join-Path $out 'dotnet') -Recurse
    }
    $wer = Join-Path $out 'electron_wer.dll'
    if (Test-Path -LiteralPath $wer) {
        Rename-Item -LiteralPath $wer -NewName 'VPNSoft_wer.dll'
    }
    $payload = (New-Item -ItemType Directory -Path (Join-Path $out 'resources/app')).FullName
    $defaultApp = Join-Path $out 'resources/default_app.asar'
    if (Test-Path -LiteralPath $defaultApp -PathType Leaf) {
        Remove-Item -LiteralPath $defaultApp
    }
    Copy-Item -LiteralPath (Join-Path $root 'windows/desktop.cjs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/system-proxy.cjs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/wininet-proxy.cs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/tun-worker.cs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/internet-guard.cs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/internet-guard.cjs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/broker.cjs') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/icon.png') -Destination $payload
    Copy-Item -LiteralPath (Join-Path $root 'windows/Install-Service.cmd') -Destination $out
    Copy-Item -LiteralPath (Join-Path $root 'windows/Setup-VPNSoft.cmd') -Destination $out
    Copy-Item -LiteralPath (Join-Path $root 'windows/README-EXE.md') -Destination (Join-Path $out 'README.md')
    & dotnet publish (Join-Path $root 'windows/broker/VPNSoft.Service.csproj') -c Release -o (Join-Path $payload 'broker') --nologo
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the VPNSoft Windows service' }
} else {
    foreach ($name in @('Open-VPNSoft.cmd', 'Stop-VPNSoft.cmd', 'README.md')) {
        Copy-Item -LiteralPath (Join-Path $root "windows/$name") -Destination $payload
    }
}

$journey = Join-Path $payload 'journey'
Copy-Item -LiteralPath (Join-Path $root 'windows/journey') -Destination $journey -Recurse
Copy-Item -LiteralPath $engineRoot -Destination (Join-Path $payload 'engines') -Recurse
Copy-Item -LiteralPath (Join-Path $root 'windows/journey.js') -Destination (Join-Path $journey 'windows.js')
Copy-Item -LiteralPath (Join-Path $root 'windows/journey.css') -Destination (Join-Path $journey 'windows.css')
$index = Join-Path $journey 'index.html'
$html = [IO.File]::ReadAllText($index)
$html = $html.Replace("connect-src 'none'", "connect-src 'self'; media-src blob:")
$html = $html.Replace('</head>', '<link rel="stylesheet" href="windows.css"></head>')
$html = $html.Replace('<script src="jsQR.js"></script>', '<script src="windows.js"></script><script src="jsQR.js"></script>')
[IO.File]::WriteAllText($index, $html)
foreach ($name in @('service.cjs', 'profile-store.cjs', 'tun.cjs', 'tun-template.json', 'package.json', 'package-lock.json')) {
    Copy-Item -LiteralPath (Join-Path $root "windows/$name") -Destination $payload
}
& npm.cmd ci --prefix $payload --omit=dev --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Could not install Windows host dependencies' }
