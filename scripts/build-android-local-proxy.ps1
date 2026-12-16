param([ValidateSet("aarch64","x86_64")][string]$Target = 'aarch64')
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$cache=if ($env:SBP_TOOLCHAIN_ROOT) { $env:SBP_TOOLCHAIN_ROOT } else { Join-Path (Split-Path $root -Parent) 'toolchain' }
$src=Join-Path $cache 'byedpi-0173'
$pin='7efde1b1296eaaa187b70e951894dde17527489c'
if (!(Test-Path -LiteralPath $src)) {
    & git -c advice.detachedHead=false clone --depth 1 --branch v0.17.3 'https://github.com/hufrea/byedpi.git' $src
    if ($LASTEXITCODE) {throw 'Cannot download pinned ByeDPI source'}
}
$head=& git -C $src rev-parse HEAD
if ($LASTEXITCODE -or $head -ne $pin) {throw 'Wrong ByeDPI revision'}
$dirty=& git -C $src status --porcelain --untracked-files=all --ignored
if ($LASTEXITCODE -or $dirty) {throw 'Unclean ByeDPI checkout'}
$abi=if ($Target -eq 'aarch64') {'arm64-v8a'} else {'x86_64'}
$dir=Join-Path $root 'crates/sbp-platform/android/src/main'
$output=Join-Path $dir "jniLibs/$abi"
$notices=Join-Path $dir 'assets/licenses'
New-Item -ItemType Directory -Force -Path $output,$notices | Out-Null
$cc=Join-Path $env:NDK_HOME "toolchains/llvm/prebuilt/windows-x86_64/bin/$Target-linux-android26-clang.cmd"
Push-Location $src
try {
    & $cc '-D_DEFAULT_SOURCE' '-I.' '-std=c99' '-O2' '-fPIE' '-pie' '-Wl,-z,max-page-size=16384' '-Wl,-z,relro,-z,now' '-s' packets.c main.c conev.c proxy.c desync.c mpool.c extend.c -o "$output/libbyedpi.so"
    if ($LASTEXITCODE) {throw 'Android local proxy compilation failed'}
    Copy-Item -LiteralPath "$src/LICENSE" -Destination "$notices/ByeDPI.txt" -Force
} finally {Pop-Location}
