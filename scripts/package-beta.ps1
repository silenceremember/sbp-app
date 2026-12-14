# Run after building the release NSIS installer and the standalone launcher.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+-beta\.\d+$') { throw 'Expected a beta version' }
$release = Join-Path $root 'target/release'
$installer = Get-Item -LiteralPath (Join-Path $release "bundle/nsis/SBP App_$($version)_x64-setup.exe")
$launcher = Get-Item -LiteralPath (Join-Path $release 'sbp-portable.exe')
$client = Get-Item -LiteralPath (Join-Path $release 'sbp-app.exe')
# Tauri restores its bundle flag in the executable immediately after NSIS completes.
if ($launcher.LastWriteTimeUtc -lt $client.LastWriteTimeUtc -or $installer.LastWriteTimeUtc.AddSeconds(2) -lt $client.LastWriteTimeUtc) {
    throw 'Rebuild the installer and portable launcher after changing the Windows application'
}
$destination = Join-Path $root "artifacts/release/v$version"
New-Item -Path $destination -ItemType Directory -Force | Out-Null
$setup = Join-Path $destination "SBP-App-$version-windows-x64-setup.exe"
$portable = Join-Path $destination "SBP-App-$version-windows-x64-portable.zip"
Copy-Item -LiteralPath $installer.FullName -Destination $setup -Force
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$stream = [IO.File]::Open($portable, [IO.FileMode]::Create, [IO.FileAccess]::Write)
try {
    $archive = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create)
    try {
        # The user configuration is created at first start and must never be distributed.
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $launcher.FullName, 'sbp-app.exe', [IO.Compression.CompressionLevel]::Optimal) | Out-Null
    } finally { $archive.Dispose() }
} finally { $stream.Dispose() }
$archive = [IO.Compression.ZipFile]::OpenRead($portable)
try {
    if ($archive.Entries.Count -ne 1 -or $archive.Entries[0].FullName -cne 'sbp-app.exe') { throw 'Unexpected portable payload' }
    $entry = $archive.Entries[0].Open()
    try {
        if ((Get-FileHash -InputStream $entry -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $launcher.FullName -Algorithm SHA256).Hash) { throw 'Portable verification failed' }
    } finally { $entry.Dispose() }
} finally { $archive.Dispose() }
$checksums = foreach ($asset in @($setup, $portable)) {
    $hash = (Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $([IO.Path]::GetFileName($asset))"
}
Set-Content -LiteralPath (Join-Path $destination 'SHA256SUMS.txt') -Value $checksums -Encoding Ascii
$checksums
