[CmdletBinding()]
param(
    [string]$SourceDir,
    [string]$Destination
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($SourceDir)) {
    $SourceDir = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..'))
}
$sourceDir = [System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\')
if (-not (Test-Path -LiteralPath $sourceDir -PathType Container)) {
    Write-Host "ERROR source directory not found: $sourceDir"
    exit 1
}

$baseName = Split-Path -Leaf $sourceDir
if ([string]::IsNullOrWhiteSpace($Destination)) {
    $parent = Split-Path -Parent $sourceDir
    $Destination = Join-Path $parent ("{0}-partA-{1}.zip" -f $baseName, (Get-Date -Format 'yyyy-MM-dd'))
}
$destination = [System.IO.Path]::GetFullPath($Destination)
$destDir = Split-Path -Parent $destination
if (-not (Test-Path -LiteralPath $destDir)) {
    New-Item -ItemType Directory -Path $destDir | Out-Null
}
if ($destination.StartsWith($sourceDir + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Host "ERROR destination must be outside the source directory: $destination"
    exit 1
}

$excludeTop = @('build', 'dist', '.git')
$files = @(Get-ChildItem -LiteralPath $sourceDir -Recurse -File | Where-Object {
    $rel = $_.FullName.Substring($sourceDir.Length + 1)
    $top = ($rel -split '\\')[0]
    $excludeTop -notcontains $top
})
$dirs = @(Get-ChildItem -LiteralPath $sourceDir -Recurse -Directory | Where-Object {
    $rel = $_.FullName.Substring($sourceDir.Length + 1)
    $top = ($rel -split '\\')[0]
    $excludeTop -notcontains $top
})

if ($files.Count -eq 0) {
    Write-Host "ERROR no files to pack in $sourceDir"
    exit 1
}

if (Test-Path -LiteralPath $destination) {
    Remove-Item -LiteralPath $destination -Force
}

$stream = [System.IO.File]::Open($destination, [System.IO.FileMode]::Create)
$archive = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($dir in $dirs) {
        $rel = $dir.FullName.Substring($sourceDir.Length + 1).Replace('\', '/')
        $entry = $archive.CreateEntry("$baseName/$rel/")
        $entry.LastWriteTime = $dir.LastWriteTime
    }
    foreach ($file in $files) {
        $rel = $file.FullName.Substring($sourceDir.Length + 1).Replace('\', '/')
        $entry = $archive.CreateEntry("$baseName/$rel", [System.IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = $file.LastWriteTime
        $target = $entry.Open()
        $input = [System.IO.File]::OpenRead($file.FullName)
        try { $input.CopyTo($target) } finally { $input.Dispose(); $target.Dispose() }
    }
} finally {
    $archive.Dispose()
    $stream.Dispose()
}

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash
Write-Host ("Packed: {0}" -f $destination)
Write-Host ("Files: {0}, directories: {1}, size: {2:N0} bytes" -f $files.Count, $dirs.Count, (Get-Item -LiteralPath $destination).Length)
Write-Host ("SHA256: {0}" -f $hash)
