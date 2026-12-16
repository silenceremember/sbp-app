param([switch]$Live)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local.ps1" doctor
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    Run-Native 'npm.cmd' @('run', 'build')
    Run-Native 'npm.cmd' @('test')
    Run-Native 'cargo' @('test', '-p', 'sbp-core', '-p', 'sbp-runtime', '-p', 'sbp-portable', '--locked')
    Run-Native 'cargo' @('check', '--workspace', '--all-targets', '--locked')
    & "$PSScriptRoot/test-desktop.ps1"
    foreach ($component in @('transport', 'tun', 'update')) {
        Push-Location "engines/$component"
        try {
            $goArguments = @('test', '-p', '2', '-mod=readonly')
            if ($component -eq 'tun') { $goArguments += @('-tags', 'with_gvisor,with_clash_api') }
            Run-Native 'go' ($goArguments + './...')
        } finally { Pop-Location }
    }
    Run-Native 'npx.cmd' @('playwright', 'test', '--config', 'playwright.local.config.ts', 'bootstrap.spec.ts')
    Run-Native 'npx.cmd' @('playwright', 'test', '--config', 'playwright.production.config.ts')
    if ($Live) {
        $env:SBP_TEST_ENGINE_DIR = (Resolve-Path 'src-tauri/engines').Path
        Run-Native 'cargo' @('test', '-p', 'sbp-runtime', '--test', 'editor_live', '--', '--ignored', '--test-threads=1')
    }
} finally { Pop-Location }
