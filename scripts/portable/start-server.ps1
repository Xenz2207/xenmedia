param([switch]$LocalOnly)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$env:XENMEDIA_DATA_DIR = $PSScriptRoot
$env:XENMEDIA_VERCEL_DIR = Join-Path $PSScriptRoot 'web'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
$port = if ($config.port) { [int]$config.port } else { 3457 }

# Never attach a tunnel to a different server already occupying this port.
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
if ($listeners.Count -gt 0) {
    throw "Port $port is already in use. Close the existing server before starting this copy."
}
if ($LocalOnly) {
    $env:XENMEDIA_NO_TUNNEL = '1'
    $env:XENMEDIA_AUTO_TUNNEL = '0'
    Write-Host "Local server: http://localhost:$port (Ctrl+C to stop)"
} else {
    $cli = Join-Path $PSScriptRoot 'bin\vercel.exe'
    $env:VERCEL_TELEMETRY_DISABLED = '1'
    & $cli whoami
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'First run on this PC: sign in to the Vercel account that owns xenmedia.'
        & $cli login
        if ($LASTEXITCODE -ne 0) { throw 'Vercel login failed. Use start-local.bat for local playback.' }
    }
    $env:XENMEDIA_NO_TUNNEL = '0'
    $env:XENMEDIA_AUTO_TUNNEL = '1'
    Write-Host 'This PC will become the main server for https://xenmedia.vercel.app/'
    Write-Host 'Wait for [Auto-Sync] success before opening the frontend. Keep this window open.'
    Write-Host 'Run only one online main server at a time. Ctrl+C stops this server and its tunnel.'
}
& (Join-Path $PSScriptRoot 'server.exe')
if ($LASTEXITCODE -ne 0) { throw "Server exited with code $LASTEXITCODE" }
