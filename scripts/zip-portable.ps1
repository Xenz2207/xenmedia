param([Parameter(Mandatory=$true)][string]$SourceDir, [Parameter(Mandatory=$true)][string]$ZipPath, [string]$BaseZip, [string]$PatchList)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = [IO.Path]::GetFullPath($SourceDir).TrimEnd('\') + '\'
$manifest = Get-Content -LiteralPath (Join-Path $root 'transfer-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$baseArchive = $null
$patches = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
if ($BaseZip) {
    $baseArchive = [IO.Compression.ZipFile]::OpenRead($BaseZip)
    $patchNames = Get-Content -LiteralPath $PatchList -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($patchName in $patchNames) { [void]$patches.Add([string]$patchName) }
}
$stream = [IO.File]::Open($ZipPath, [IO.FileMode]::CreateNew)
$zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create)
try {
    # The manifest includes Hidden/System files as well as the visible payload.
    foreach ($name in (@($manifest.files.path) + @('transfer-manifest.json'))) {
        $entry = $zip.CreateEntry($name, [IO.Compression.CompressionLevel]::NoCompression)
        if ($baseArchive -and $name -ne 'transfer-manifest.json' -and -not $patches.Contains([string]$name)) {
            $baseEntry = $baseArchive.GetEntry($name)
            if (-not $baseEntry) { throw "Base ZIP entry missing: $name" }
            $sourceStream = $baseEntry.Open()
        } else {
            $sourceStream = [IO.FileStream]::new((Join-Path $root $name), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, 8388608, [IO.FileOptions]::SequentialScan)
        }
        $content = $entry.Open()
        try { $sourceStream.CopyTo($content, 8388608) }
        finally { $content.Dispose(); $sourceStream.Dispose() }
    }
} finally { $zip.Dispose(); $stream.Dispose(); if ($baseArchive) { $baseArchive.Dispose() } }
$read = [IO.Compression.ZipFile]::OpenRead($ZipPath)
try {
    if ($read.Entries.Count -ne $manifest.files.Count + 1) { throw 'ZIP entry count mismatch' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $count = 0
        foreach ($file in $manifest.files) {
            $entry = $read.GetEntry($file.path)
            if (-not $entry -or $entry.Length -ne $file.bytes) { throw "ZIP size mismatch: $($file.path)" }
            $content = $entry.Open()
            try { $actual = [BitConverter]::ToString($sha.ComputeHash($content)).Replace('-', '').ToLowerInvariant() }
            finally { $content.Dispose() }
            if ($actual -ne $file.sha256) { throw "ZIP SHA256 mismatch: $($file.path)" }
            $count++
            if ($count % 100 -eq 0) { Write-Host "ZIP verification: $count/$($manifest.files.Count)" }
        }
    } finally { $sha.Dispose() }
} finally { $read.Dispose() }
$zipHash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$ZipPath.sha256", "$zipHash  $([IO.Path]::GetFileName($ZipPath))`n", [Text.UTF8Encoding]::new($false))
Write-Host "PASS: ZIP64 contains $($manifest.files.Count) verified files including hidden library data."
