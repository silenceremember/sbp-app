param([ValidateSet('aarch64', 'x86_64')][string]$Target = 'aarch64', [switch]$Dev)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$androidRoot = Join-Path $projectRoot 'src-tauri/gen/android'
$rustTarget = if ($Target -eq 'aarch64') { 'aarch64-linux-android' } else { 'x86_64-linux-android' }
$abi = if ($Target -eq 'aarch64') { 'arm64-v8a' } else { 'x86_64' }
$variant = if ($Target -eq 'aarch64') { 'Arm64' } else { 'X86_64' }
$ndkBin = Join-Path $env:NDK_HOME 'toolchains/llvm/prebuilt/windows-x86_64/bin'
$compiler = Join-Path $ndkBin ($rustTarget + '26-clang.cmd')
[Environment]::SetEnvironmentVariable('CARGO_TARGET_' + $rustTarget.ToUpper().Replace('-', '_') + '_LINKER', $compiler, 'Process')
[Environment]::SetEnvironmentVariable('CC_' + $rustTarget.Replace('-', '_'), $compiler, 'Process')
[Environment]::SetEnvironmentVariable('AR_' + $rustTarget.Replace('-', '_'), (Join-Path $ndkBin 'llvm-ar.exe'), 'Process')
$env:TAURI_ANDROID_PROJECT_PATH = $androidRoot
$env:TAURI_ANDROID_PACKAGE_UNESCAPED = 'app.sbp.client'
$env:WRY_ANDROID_PACKAGE = 'app.sbp.client'
$env:WRY_ANDROID_LIBRARY = 'sbp_app'
$env:WRY_ANDROID_KOTLIN_FILES_OUT_DIR = Join-Path $androidRoot 'app/src/main/java/app/sbp/client/generated'
$vite = $null
Push-Location $projectRoot
try {
    if ($Dev) {
        $vite = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('node_modules/vite/bin/vite.js', '--host', '127.0.0.1') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru
        $env:TAURI_CONFIG = '{"build":{"devUrl":"http://127.0.0.1:1420"}}'
        Run-Native 'adb' @('reverse', 'tcp:1420', 'tcp:1420')
    } else { Run-Native 'npm.cmd' @('run', 'build') }
    $arguments = @('build', '--package', 'sbp-app', '--target', $rustTarget, '--lib', '--locked')
    if (!$Dev) { $arguments += @('--features', 'tauri/custom-protocol') }
    Run-Native 'cargo' $arguments
    $jniDir = Join-Path $androidRoot ('app/src/main/jniLibs/' + $abi)
    New-Item -ItemType Directory -Force -Path $jniDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $projectRoot "target/$rustTarget/debug/libsbp_app.so") -Destination (Join-Path $jniDir 'libsbp_app.so') -Force
    # The native library was built above. Copying it avoids privileged Windows symlinks.
    Push-Location $androidRoot
    try { Run-Native './gradlew.bat' @("assemble${variant}Debug", '-x', "rustBuild${variant}Debug", '--max-workers=2', '-Dorg.gradle.jvmargs=-Xmx1536m -Dfile.encoding=UTF-8', '--console=plain') }
    finally { Pop-Location }
    $apk = @(Get-ChildItem -LiteralPath (Join-Path $androidRoot ('app/build/outputs/apk/' + $variant.ToLower() + '/debug')) -Filter '*.apk' -File)
    if ($apk.Count -ne 1) { throw 'Expected one APK' }
    Write-Host "Built Android APK: $($apk[0].FullName)"
    if ($Dev) {
        Run-Native 'adb' @('install', '-r', $apk[0].FullName)
        Run-Native 'adb' @('shell', 'am', 'start', '-n', 'app.sbp.client/.MainActivity')
        Write-Host 'Android UI hot reload is active over USB. Ctrl+C stops the dev server. Rust changes require restarting this command.'
        Wait-Process -Id $vite.Id
    }
} finally {
    if ($vite -and !$vite.HasExited) { Stop-Process -Id $vite.Id }
    Pop-Location
}
