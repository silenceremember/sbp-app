param([ValidateSet('aarch64', 'x86_64')][string]$Target = 'aarch64', [switch]$Dev, [switch]$Release, [switch]$Check)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$androidRoot = Join-Path $projectRoot 'src-tauri/gen/android'
$rustTarget = if ($Target -eq 'aarch64') { 'aarch64-linux-android' } else { 'x86_64-linux-android' }
$abi = if ($Target -eq 'aarch64') { 'arm64-v8a' } else { 'x86_64' }
$variant = if ($Target -eq 'aarch64') { 'Arm64' } else { 'X86_64' }
$ndkBin = Join-Path $env:NDK_HOME 'toolchains/llvm/prebuilt/windows-x86_64/bin'
$compiler = Join-Path $ndkBin ($rustTarget + '26-clang.cmd')
[Environment]::SetEnvironmentVariable('CARGO_TARGET_' + $rustTarget.ToUpper().Replace('-', '_') + '_LINKER', $compiler, 'Process')
[Environment]::SetEnvironmentVariable('CARGO_TARGET_' + $rustTarget.ToUpper().Replace('-', '_') + '_RUSTFLAGS', '-C link-arg=-Wl,-z,max-page-size=16384', 'Process')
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
    if ($Check) {
        Run-Native 'cargo' @('check', '--package', 'sbp-app', '--target', $rustTarget, '--lib', '--locked')
        return
    }
    & "$PSScriptRoot/build-android-local-proxy.ps1" -Target $Target
    if ($Dev) {
        $vite = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('node_modules/vite/bin/vite.js', '--host', '127.0.0.1') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru
        $env:TAURI_CONFIG = '{"build":{"devUrl":"http://127.0.0.1:1420"}}'
        Run-Native 'adb' @('reverse', 'tcp:1420', 'tcp:1420')
    } else {
        $env:VITE_SBP_DEMO = '0'
        $env:TAURI_CONFIG = $null
        Run-Native 'npm.cmd' @('run', 'build')
    }
    $arguments = @('build', '--package', 'sbp-app', '--target', $rustTarget, '--lib', '--locked')
    if (!$Dev) { $arguments += @('--features', 'tauri/custom-protocol') }
    $profile = if ($Release) { 'release' } else { 'debug' }
    $buildType = if ($Release) { 'Release' } else { 'Debug' }
    if ($Release) {
        # Bound peak link memory on 8 GiB Windows hosts. Keep release semantics
        # and optimized native code, without whole-workspace fat LTO.
        $env:CARGO_PROFILE_RELEASE_LTO = 'off'
        $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '8'
        $env:CARGO_PROFILE_RELEASE_OPT_LEVEL = '2'
        $arguments += '--release'
    }
    Run-Native 'cargo' $arguments
    $jniDir = Join-Path $androidRoot ('app/src/main/jniLibs/' + $abi)
    New-Item -ItemType Directory -Force -Path $jniDir | Out-Null
    $targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $projectRoot 'target' }
    Copy-Item -LiteralPath (Join-Path $targetDir "$rustTarget/$profile/libsbp_app.so") -Destination (Join-Path $jniDir 'libsbp_app.so') -Force
    # The native library was built above. Copying it avoids privileged Windows symlinks.
    $gradleTasks = @("assemble$variant$buildType")
    if ($Release) {
        $gradleTasks += @("bundle$variant$buildType", '--max-workers=1', '-PsbpLocalRelease=true', '-Pkotlin.compiler.execution.strategy=in-process')
    } else { $gradleTasks += '--max-workers=2' }
    $gradleTasks += @('-x', "rustBuild$variant$buildType", '-Dorg.gradle.jvmargs=-Xmx1536m -Dfile.encoding=UTF-8', '--console=plain')
    Push-Location $androidRoot
    try { Run-Native './gradlew.bat' $gradleTasks }
    finally { Pop-Location }
    $outputs = Join-Path $androidRoot 'app/build/outputs'
    $apk = @(Get-ChildItem -LiteralPath (Join-Path $outputs ('apk/' + $variant.ToLower() + '/' + $profile)) -Filter '*.apk' -File)
    if ($apk.Count -ne 1) { throw 'Expected one APK' }
    if ($Release) {
        $aab = @(Get-ChildItem -LiteralPath (Join-Path $outputs 'bundle/arm64Release') -Filter '*.aab' -File)
        if ($aab.Count -ne 1) { throw 'Expected one Android App Bundle' }
        & "$PSScriptRoot/sign-android-release.ps1" -Apk $apk[0].FullName -Bundle $aab[0].FullName
        return
    }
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
