# Run after scripts/local.ps1 installer. Both packages use that release build.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') | ConvertFrom-Json).version
if ($version -cnotmatch '^\d+\.\d+\.\d+-beta\.\d+$') { throw 'Expected a beta version' }
if ((Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version -cne $version) {
    throw "package.json must match the Tauri version $version"
}
$release = Join-Path $root 'target/release'
$installer = Get-Item -LiteralPath (Join-Path $release "bundle/nsis/SBP App_$($version)_x64-setup.exe")
$client = Get-Item -LiteralPath (Join-Path $release 'sbp-app.exe')
foreach ($binary in @($client, $installer)) {
    if ($binary.VersionInfo.ProductVersion -cne $version) {
        throw "Expected $version in $($binary.Name), found '$($binary.VersionInfo.ProductVersion)'. Rebuild the installer."
    }
}
# Tauri restores its bundle flag in the executable immediately after NSIS completes.
if ($installer.LastWriteTimeUtc.AddSeconds(2) -lt $client.LastWriteTimeUtc) {
    throw 'Rebuild the installer after changing the Windows application'
}

# Use the same Rust toolchain as the installer. Cargo tracks the completed app
# and each allowed resource through crates/sbp-portable/build.rs.
. "$PSScriptRoot/local.ps1" doctor | Out-Host
$previousBinDir = $env:SBP_PORTABLE_BIN_DIR
Push-Location $root
try {
    $metadata = & cargo metadata --format-version 1 --no-deps --locked
    if ($LASTEXITCODE -ne 0) { throw 'Unable to read Cargo workspace versions' }
    $packages = ($metadata | ConvertFrom-Json).packages
    foreach ($name in 'sbp-app', 'sbp-runtime', 'sbp-portable') {
        $package = $packages | Where-Object { $_.name -eq $name }
        if ($package.version -cne $version) { throw "$name must match the Tauri version $version" }
    }
    $env:SBP_PORTABLE_BIN_DIR = $client.DirectoryName
    Invoke-SbpWindowsRelease {
        Run-Native 'cargo' @('build', '--locked', '--release', '--target-dir', 'target', '-p', 'sbp-portable')
    }
} finally {
    Pop-Location
    $env:SBP_PORTABLE_BIN_DIR = $previousBinDir
}
$launcher = Get-Item -LiteralPath (Join-Path $release 'sbp-portable.exe')
if ($launcher.LastWriteTimeUtc -lt $client.LastWriteTimeUtc) {
    throw 'The portable launcher is older than the Windows application'
}
Run-Native 'node' @((Join-Path $root 'scripts/verify-windows-paths.mjs'), $client.FullName, $launcher.FullName)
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
