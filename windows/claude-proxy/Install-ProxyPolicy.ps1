[CmdletBinding()]
param([switch]$CompileOnly, [switch]$Remove)

$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'policy.log'
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
$testCurl = Join-Path $PSScriptRoot 'proxy-policy-test-curl.exe'
$claudeRoot = Join-Path $env:APPDATA 'Claude\claude-code'
$proxy = 'http://127.0.0.1:17733'
$sourceFile = Join-Path $env:ProgramFiles 'VPNSoft\resources\app\internet-guard.cs'
$pause = Join-Path $PSScriptRoot 'pause'

function Write-Result([string]$Message) {
    Add-Content -LiteralPath $log -Value ('{0:O} {1}' -f (Get-Date), $Message)
}

function Get-TestIp([string]$Program, [string]$ProxyUrl) {
    $args = @('--disable', '--silent', '--fail', '--max-time', '6')
    if ($ProxyUrl) { $args += @('--noproxy', 'never-match.invalid', '--proxy', $ProxyUrl) }
    else { $args += @('--noproxy', '*') }
    $answer = & $Program @args 'https://api.ipify.org/'
    if ($LASTEXITCODE -eq 0) { return ([string]$answer).Trim() }
    return ''
}

try {
    $source = (Get-Content -LiteralPath $sourceFile -Raw).Replace('namespace VPNSoft', 'namespace VPNSoftClaudeProxy')
    $source = $source.Replace('ade1e891-70c6-4e78-bee6-24dbdf061c8e', '82a2b9ec-c988-4c88-b65a-f04758963921')
    if (!$source.Contains('public static InternetGuard OpenForVerifiedTunnel')) { throw 'Unexpected WFP source.' }
    $method = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'ProxyPolicy.cs') -Raw
    $source = $source.Replace('        public static InternetGuard OpenForVerifiedTunnel', "$method`r`n        public static InternetGuard OpenForVerifiedTunnel")
    Add-Type -TypeDefinition $source
    if ($CompileOnly) { return }

    $apps = @(Get-ChildItem -LiteralPath $claudeRoot -Filter 'claude.exe' -File -Recurse |
        Where-Object FullName -Match '\\claude-code\\\d+\.\d+\.\d+\\[a-fA-F0-9]+\\claude\.exe$' |
        ForEach-Object FullName)
    if (!$apps.Count) { throw 'No installed Claude Code binaries found.' }
    if ($Remove) {
        [VPNSoftClaudeProxy.InternetGuard]::SetProxyOnly([string[]]$apps, $false)
        Write-Result 'Removed Claude Code proxy-only policy.'
        return
    }

    $config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
    $baseline = Get-TestIp $curl ''
    if (!$config.exitServer -or !$baseline -or $baseline -eq $config.exitServer) { throw 'Expected different public IPs on the primary and exit routes.' }
    if ((Get-TestIp $curl $proxy) -ne $config.exitServer) { throw 'The verified proxy is not available.' }
    Copy-Item -LiteralPath $curl -Destination $testCurl -Force
    try {
        [VPNSoftClaudeProxy.InternetGuard]::SetProxyOnly(@($testCurl), $true)
        if ((Get-TestIp $testCurl $proxy) -ne $config.exitServer) { throw 'Filtered process cannot use the exit proxy.' }
        if ((Get-TestIp $testCurl '') -ne '') { throw 'Filtered process could reach the internet outside the proxy.' }
        if ((Get-TestIp $testCurl 'http://127.0.0.1:10809') -ne '') { throw 'Filtered process could use the primary HTTP proxy.' }
        if ((Get-TestIp $testCurl 'socks5h://127.0.0.1:17680') -ne '') { throw 'Filtered process could use the primary SOCKS proxy.' }
        try {
            New-Item -Path $pause -ItemType File -ErrorAction Stop | Out-Null
            Start-Sleep -Seconds 6
            if ((Get-TestIp $testCurl $proxy) -ne '') { throw 'Filtered process could use a paused proxy.' }
            if ((Get-TestIp $curl '') -ne $baseline) { throw 'The primary route changed during the isolated outage test.' }
        } finally {
            Remove-Item -LiteralPath $pause -ErrorAction Ignore
        }
        $wait = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ((Get-TestIp $testCurl $proxy) -eq $config.exitServer) { break }
            Start-Sleep -Milliseconds 600
        } while ($wait.Elapsed.TotalSeconds -lt 18)
        if ((Get-TestIp $testCurl $proxy) -ne $config.exitServer) { throw 'The isolated proxy did not recover.' }
        Write-Result 'Exit proxy, bypass protection, simulated outage and recovery passed. The primary route stayed online.'
        [VPNSoftClaudeProxy.InternetGuard]::SetProxyOnly([string[]]$apps, $true)
        Write-Result ('Installed persistent Windows filters for ' + $apps.Count + ' Claude Code executable(s).')
    } finally {
        [VPNSoftClaudeProxy.InternetGuard]::SetProxyOnly(@($testCurl), $false)
        Remove-Item -LiteralPath $testCurl -ErrorAction Ignore
    }
} catch {
    Write-Result ('ERROR ' + $_.Exception.Message)
    exit 1
}
