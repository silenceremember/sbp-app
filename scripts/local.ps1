param(
    [ValidateSet('doctor', 'ui', 'dev', 'demo', 'check', 'test', 'build', 'installer', 'bundle', 'engines', 'android', 'android-dev', 'android-check', 'android-release')]
    [string]$Task = 'doctor',
    [ValidateSet('aarch64', 'x86_64')][string]$AndroidTarget = 'aarch64'
)
$ErrorActionPreference = 'Stop'
# Windows PowerShell can auto-load Utility in a child scope before the engine
# script uses its exported functions (notably Get-FileHash). Keep them global.
Import-Module Microsoft.PowerShell.Utility -Global -ErrorAction Stop
$env:PYTHONUTF8 = '1'
$projectRoot = Split-Path $PSScriptRoot -Parent
$toolchainRoot = if ($env:SBP_TOOLCHAIN_ROOT) { $env:SBP_TOOLCHAIN_ROOT } else { Join-Path (Split-Path $projectRoot -Parent) 'toolchain' }
function Run-Native([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed with exit code $LASTEXITCODE" }
}
function Invoke-SbpWindowsRelease([scriptblock]$Build) {
    # Rust embeds dependency source paths in panic locations, even after stripping.
    # Keep linker options and restore the caller's environment for debug builds.
    $previous = $env:CARGO_ENCODED_RUSTFLAGS
    $separator = [char]31
    try {
        $flags = @()
        if ($previous) { $flags += $previous.Split($separator) }
        elseif ($env:RUSTFLAGS) { $flags += $env:RUSTFLAGS.Trim() -split '\s+' }
        elseif ($env:RUSTUP_TOOLCHAIN -eq 'stable-x86_64-pc-windows-gnu') {
            $flags += $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS.Trim() -split '\s+'
        }
        if ($env:USERPROFILE) { $flags += "--remap-path-prefix=$env:USERPROFILE=/user" }
        if ($env:CARGO_HOME) {
            $cargoHome = [IO.Path]::GetFullPath($env:CARGO_HOME)
            $flags += "--remap-path-prefix=$cargoHome=/cargo"
        }
        $flags += "--remap-path-prefix=$projectRoot=/sbp-app"
        $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $separator
        & $Build
    } finally { $env:CARGO_ENCODED_RUSTFLAGS = $previous }
}
# Process-local environment: never replace the user's system PATH or default Rust toolchain.
if (Test-Path "$toolchainRoot/cargo/bin/cargo.exe") {
    $env:CARGO_HOME = "$toolchainRoot/cargo"
    $env:RUSTUP_HOME = "$toolchainRoot/rustup"
    $env:PATH = "$env:CARGO_HOME/bin;$env:PATH"
}
if (Test-Path "$toolchainRoot/go/bin/go.exe") { $env:PATH = "$toolchainRoot/go/bin;$env:PATH" }
$llvm = Get-ChildItem -LiteralPath $toolchainRoot -ErrorAction SilentlyContinue -Directory -Filter 'llvm-mingw-*-ucrt-x86_64' | Sort-Object Name -Descending | Select-Object -First 1
if ($llvm) {
    $env:PATH = "$($llvm.FullName)/bin;$env:PATH"
    $env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = 'x86_64-w64-mingw32-clang.exe'
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS = '-C dlltool=llvm-dlltool.exe -C link-self-contained=yes'
    $env:CC_x86_64_pc_windows_gnu = 'x86_64-w64-mingw32-clang.exe'
    $env:AR_x86_64_pc_windows_gnu = 'llvm-ar.exe'
    $env:WINDRES = 'x86_64-w64-mingw32-windres.exe'
    # Cargo does not propagate target RUSTFLAGS to Windows host build scripts
    # during Android cross-compilation. LLVM's driver still needs Rust's GCC ABI libraries.
    $rustSysroot = & rustc --print sysroot
    $env:LIBRARY_PATH = "$rustSysroot/lib/rustlib/x86_64-pc-windows-gnu/lib/self-contained"
}
$jdk = Get-ChildItem -LiteralPath $toolchainRoot -ErrorAction SilentlyContinue -Directory -Filter 'jdk-21*' | Sort-Object Name -Descending | Select-Object -First 1
if ($jdk) { $env:JAVA_HOME = $jdk.FullName; $env:PATH = "$env:JAVA_HOME/bin;$env:PATH" }
if (Test-Path "$toolchainRoot/android-sdk") {
    $env:ANDROID_HOME = "$toolchainRoot/android-sdk"
    $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
    $env:NDK_HOME = "$env:ANDROID_HOME/ndk/28.2.13676358"
    $env:PATH = "$env:ANDROID_HOME/platform-tools;$env:PATH"
}
if (!$env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = '2' }
Push-Location $projectRoot
try {
    switch ($Task) {
        'doctor' {
            foreach ($tool in @('node', 'cargo', 'rustc', 'go', 'java', 'javac', 'adb', 'x86_64-w64-mingw32-clang')) {
                $found = Get-Command $tool -ErrorAction SilentlyContinue
                [pscustomobject]@{ Tool = $tool; Path = if ($found) { $found.Source } else { 'MISSING' } }
            }
            if (Get-Command cargo -ErrorAction SilentlyContinue) { Run-Native 'cargo' @('--version') }
        }
        'ui' { Run-Native 'npm.cmd' @('run', 'dev') }
        'bundle' { Run-Native 'npx.cmd' @('tauri', 'bundle', '--debug', '--bundles', 'nsis', '--config', 'src-tauri/tauri.fast-bundle.conf.json') }
        'engines' { & "$PSScriptRoot/prepare-windows.ps1" }
        'check' {
            Run-Native 'npx.cmd' @('tsc', '-b')
            Run-Native 'cargo' @('check', '-p', 'sbp-core', '-p', 'sbp-runtime', '--locked')
        }
        'test' {
            Run-Native 'cargo' @('test', '-p', 'sbp-core', '-p', 'sbp-runtime', '--locked')
            New-Item -ItemType Directory -Force -Path artifacts | Out-Null
            $nativeTestArguments = @('--edition', '2024', '--test', 'src-tauri/src/protection_windows.rs', '-o', 'artifacts/dpapi-native-test.exe')
            if ($llvm) { $nativeTestArguments += @('-C', 'linker=x86_64-w64-mingw32-clang.exe', '-C', 'dlltool=llvm-dlltool.exe', '-C', 'link-self-contained=yes') }
            Run-Native 'rustc' $nativeTestArguments
            Run-Native './artifacts/dpapi-native-test.exe' @()
            Run-Native 'npx.cmd' @('playwright', 'test', '--config', 'playwright.local.config.ts')
        }
        { $_ -in 'dev', 'demo', 'build', 'installer' } {
            & "$PSScriptRoot/prepare-windows.ps1"
            $env:VITE_SBP_DEMO = if ($Task -eq 'demo') { '1' } else { '0' }
            if ($Task -in @('dev', 'demo')) { Run-Native 'npx.cmd' @('tauri', 'dev') }
            elseif ($Task -eq 'build') { Run-Native 'npx.cmd' @('tauri', 'build', '--debug', '--no-bundle') }
            else { Invoke-SbpWindowsRelease { Run-Native 'npx.cmd' @('tauri', 'build', '--bundles', 'nsis') } }
        }
        { $_ -in 'android', 'android-dev', 'android-check', 'android-release' } {
            if (!(Test-Path "$env:NDK_HOME/toolchains/llvm")) { throw 'Android NDK 28.2.13676358 is missing.' }
            if ($Task -eq 'android-release' -and $AndroidTarget -ne 'aarch64') { throw 'Signed releases target ARM64 only.' }
            $rustTarget = if ($AndroidTarget -eq 'aarch64') { 'aarch64-linux-android' } else { 'x86_64-linux-android' }
            if ($rustTarget -notin @(& rustup target list --installed)) { Run-Native 'rustup' @('target', 'add', $rustTarget) }
            if (!(Test-Path 'src-tauri/gen/android/app/build.gradle.kts')) { Run-Native 'npx.cmd' @('tauri', 'android', 'init', '--ci', '--skip-targets-install') }
            Run-Native 'python' @('scripts/configure-android.py')
            if ($Task -ne 'android-check') {
                $env:SBP_ANDROID_ABI = if ($AndroidTarget -eq 'aarch64') { 'arm64-v8a' } else { 'x86_64' }
                if (!$env:GOMAXPROCS) { $env:GOMAXPROCS = '2' }
                Run-Native 'python' @('scripts/prepare-android.py')
            }
            & "$PSScriptRoot/build-android-local.ps1" -Target $AndroidTarget -Dev:($Task -eq 'android-dev') -Release:($Task -eq 'android-release') -Check:($Task -eq 'android-check')
        }
    }
} finally { Pop-Location }
