$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$port = 3457
$config = $null
$configPath = Join-Path $PSScriptRoot 'config.json'
if (Test-Path -LiteralPath $configPath) {
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    if ($config.port) { $port = [int]$config.port }
}
$localUrl = "http://127.0.0.1:$port"
$backendReady = $false
$status = $null
# A different application can bind 127.0.0.1 while XenMedia listens on 0.0.0.0.
foreach ($address in @('127.0.0.1', '127.0.0.2')) {
    try {
        $candidate = Invoke-RestMethod "http://${address}:$port/api/config" -TimeoutSec 20
        if ($candidate.appName -eq 'XenMedia') {
            $localUrl = "http://${address}:$port"
            $status = $candidate
            $backendReady = $true
            break
        }
    } catch {}
}
if (-not $backendReady) {
    Write-Host 'Starting XenMedia backend...'
    $localUrl = "http://127.0.0.2:$port"
    $env:XENMEDIA_NO_TUNNEL = '1'
    Start-Process -FilePath (Join-Path $PSScriptRoot 'server.exe') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            $candidate = Invoke-RestMethod "$localUrl/api/config" -TimeoutSec 20
            if ($candidate.appName -eq 'XenMedia') {
                $status = $candidate
                $backendReady = $true
                break
            }
        } catch { Start-Sleep -Milliseconds 500 }
    }
    if (-not $backendReady) { throw "Backend did not start at $localUrl" }
}

function Find-VercelProjectDir {
    $candidates = @()
    if ($env:XENMEDIA_VERCEL_DIR) { $candidates += $env:XENMEDIA_VERCEL_DIR }
    if ($config -and $config.vercelProjectDir) { $candidates += [string]$config.vercelProjectDir }
    $candidates += $PSScriptRoot
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) { $candidates += (Join-Path $desktop 'xenmedia') }
    foreach ($dir in ($candidates | Select-Object -Unique)) {
        if ($dir -and (Test-Path -LiteralPath (Join-Path $dir '.vercel\project.json')) -and (Test-Path -LiteralPath (Join-Path $dir 'public'))) {
            return $dir
        }
    }
    return $null
}

function Sync-VercelServerConfig([string]$serverUrl) {
    $projectDir = Find-VercelProjectDir
    if (-not $projectDir) {
        Write-Host '[Sync] Vercel project folder not found; skipping auto-sync to xenmedia.vercel.app.'
        return $false
    }
    $configFile = Join-Path $projectDir 'public\server-config.json'
    $json = (@{ serverUrl = $serverUrl } | ConvertTo-Json) + "`n"
    [System.IO.File]::WriteAllText($configFile, $json, [System.Text.UTF8Encoding]::new($false))

    $vercelCmd = Get-Command vercel.cmd -ErrorAction SilentlyContinue
    if (-not $vercelCmd) { $vercelCmd = Get-Command vercel -ErrorAction SilentlyContinue }
    if (-not $vercelCmd) {
        Write-Host "[Sync] Updated $configFile, but Vercel CLI was not found."
        return $false
    }
    Write-Host "Syncing main server URL to https://xenmedia.vercel.app ..."
    Push-Location -LiteralPath $projectDir
    try {
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & $vercelCmd.Source --prod --yes 2>&1 | Out-Host
        $exitCode = $LASTEXITCODE
        $ErrorActionPreference = $prevPref
        if ($exitCode -eq 0) {
            Write-Host "Synced https://xenmedia.vercel.app/server-config.json -> $serverUrl"
            return $true
        }
        Write-Warning "Vercel sync exited with code $exitCode. You can still use the direct ?server= link."
        return $false
    } catch {
        Write-Warning "Vercel sync failed: $($_.Exception.Message)"
        return $false
    } finally {
        Pop-Location
    }
}

function Get-ActiveQuickTunnelUrl([int]$targetPort) {
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match ":${targetPort}(\s|$)" }
        foreach ($p in $procs) {
            $lines = netstat -ano | Select-String "LISTENING\s+$($p.ProcessId)$"
            foreach ($line in $lines) {
                if ($line.ToString() -match '127\.0\.0\.1:(\d+)') {
                    $metricsPort = $Matches[1]
                    try {
                        $qt = Invoke-RestMethod "http://127.0.0.1:${metricsPort}/quicktunnel" -TimeoutSec 3
                        if ($qt.hostname -match '^[a-z0-9-]+\.trycloudflare\.com$') {
                            $url = "https://$($qt.hostname)"
                            $cfg = Invoke-RestMethod "$url/api/config" -TimeoutSec 6
                            if ($cfg.appName -eq 'XenMedia') { return $url }
                        }
                    } catch {}
                }
            }
        }
    } catch {}
    return $null
}

function Open-ConnectedWeb([string]$serverUrl) {
    $synced = Sync-VercelServerConfig $serverUrl
    $webUrl = if ($synced) {
        'https://xenmedia.vercel.app/'
    } else {
        'https://xenmedia.vercel.app/?server=' + [Uri]::EscapeDataString($serverUrl)
    }
    Write-Host "Server: $serverUrl"
    Write-Host "Auto-connect web URL (PC & phone): https://xenmedia.vercel.app/"
    Write-Host "Direct fallback link: https://xenmedia.vercel.app/?server=$([Uri]::EscapeDataString($serverUrl))"
    Start-Process $webUrl
}

if ($status.tunnelUrl -match '^https://[a-z0-9-]+\.trycloudflare\.com$') {
    Open-ConnectedWeb $status.tunnelUrl
    Write-Host 'Using the tunnel already managed by the backend.'
    exit 0
}

$existingTunnel = Get-ActiveQuickTunnelUrl $port
if ($existingTunnel) {
    Open-ConnectedWeb $existingTunnel
    Write-Host 'Using the active Cloudflare Tunnel already running on this PC.'
    exit 0
}

$tunnelBin = Join-Path $PSScriptRoot 'cloudflared.exe'
if (-not (Test-Path -LiteralPath $tunnelBin)) { $tunnelBin = (Get-Command cloudflared -ErrorAction Stop).Source }
Write-Host 'Starting Cloudflare Tunnel. Keep this window open; press Ctrl+C to stop.'
$opened = $false
# Windows PowerShell wraps native stderr as ErrorRecord; Cloudflare writes its normal logs there.
$ErrorActionPreference = 'Continue'
& $tunnelBin tunnel --url $localUrl --no-autoupdate 2>&1 | ForEach-Object {
    $line = $_.ToString()
    Write-Host $line
    if (-not $opened -and $line -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
        $opened = $true
        Open-ConnectedWeb $Matches[0]
    }
}
if (-not $opened) { Write-Error 'Tunnel URL was not received. Check the Cloudflare output above.'; exit 1 }
