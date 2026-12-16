param([Parameter(Mandatory)][string]$Apk, [Parameter(Mandatory)][string]$Bundle)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') | ConvertFrom-Json).version
$keys = Join-Path (Split-Path $root -Parent) 'private/sbp-app-android'
$store = Join-Path $keys 'release.p12'
$password = Join-Path $keys 'password.dpapi'
if (!(Test-Path -LiteralPath $store) -or !(Test-Path -LiteralPath $password)) {
    throw 'Restore the original Android signing key and protected password before building a release.'
}
$tools = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
$work = Join-Path $root 'src-tauri/gen/android/app/build/signed'
$destination = Join-Path $root "artifacts/release/v$version"
New-Item -ItemType Directory -Force -Path $work | Out-Null
$base = Join-Path $work "SBP-App-$version-android-arm64"
$signedApk = "$base.apk"
$signedBundle = "$base.aab"
# Sign after Gradle exits. Credentials stay out of build files, command
# arguments, the Gradle daemon and its configuration cache.
$secret = ConvertTo-SecureString (Get-Content -LiteralPath $password -Raw)
try {
    $env:SBP_SIGN_PASS = [Net.NetworkCredential]::new('', $secret).Password
    Run-Native 'java.exe' @('-jar', "$tools/lib/apksigner.jar", 'sign', '--ks', $store, '--ks-key-alias', 'sbp-app', '--ks-pass', 'env:SBP_SIGN_PASS', '--v4-signing-enabled', 'false', '--out', $signedApk, $Apk)
    Run-Native 'jarsigner.exe' @('-keystore', $store, '-storepass:env', 'SBP_SIGN_PASS', '-signedjar', $signedBundle, $Bundle, 'sbp-app')
    Run-Native 'jarsigner.exe' @('-verify', '-strict', '-keystore', $store, '-storepass:env', 'SBP_SIGN_PASS', $signedBundle, 'sbp-app')
} finally {
    $env:SBP_SIGN_PASS = $null
    $secret.Dispose()
}
Run-Native 'java.exe' @('-jar', "$tools/lib/apksigner.jar", 'verify', '--verbose', '--print-certs', $signedApk)
Run-Native "$tools/zipalign.exe" @('-c', '-P', '16', '4', $signedApk)
Run-Native 'python' @("$PSScriptRoot/verify-android-release.py", $signedApk, $signedBundle)

New-Item -ItemType Directory -Force -Path $destination | Out-Null
$hashes = foreach ($file in @($signedApk, $signedBundle)) {
    $asset = Join-Path $destination (Split-Path $file -Leaf)
    Copy-Item -LiteralPath $file -Destination $asset -Force
    $hash = (Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $([IO.Path]::GetFileName($asset))"
}
Set-Content -LiteralPath (Join-Path $destination 'SHA256SUMS-android.txt') -Value $hashes -Encoding Ascii
$updateKey=Join-Path (Split-Path $root -Parent) 'private/sbp-app-update-ed25519.pem'
if (Test-Path -LiteralPath $updateKey) {
    Run-Native 'node' @("$PSScriptRoot/sign-android-feed.mjs", $destination, $updateKey)
} else {
    Write-Warning 'APK and bundle signed. Supply the original Ed25519 key to sign-android-feed.mjs before publishing release/android.json.'
}
Write-Host "Verified Android release in $destination"
$hashes
