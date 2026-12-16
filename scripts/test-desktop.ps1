# Run from the project root using the toolchain selected by local.ps1.
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    & cargo test -p sbp-app --lib --locked
    if ($LASTEXITCODE -ne 0) { throw 'Application tests failed' }
    return
}

# The MinGW test harness does not inherit the Tauri executable's Common
# Controls dependency. Give the harness its own manifest, never the app.
$build = & cargo test -p sbp-app --lib --locked --no-run --message-format=json-render-diagnostics
if ($LASTEXITCODE -ne 0) { throw 'Could not build the Windows test suite' }
$suite = @($build | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object {
    $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'sbp_app' -and $_.profile.test -and $_.executable
})
if ($suite.Count -ne 1) { throw 'Expected one Windows library test executable' }
$directory = New-Item -ItemType Directory -Force -Path 'artifacts/windows-tests'
$testExe = Join-Path $directory.FullName 'sbp-tests.exe'
Copy-Item -LiteralPath $suite[0].executable -Destination $testExe -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows-tests.manifest') -Destination "$testExe.manifest" -Force
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
$loader = Join-Path $target 'debug/WebView2Loader.dll'
if (Test-Path -LiteralPath $loader) {
    Copy-Item -LiteralPath $loader -Destination $directory.FullName -Force
}
& $testExe
if ($LASTEXITCODE -ne 0) { throw 'Windows application tests failed' }
