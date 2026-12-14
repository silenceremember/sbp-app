param([switch]$Live)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local.ps1" doctor
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    Run-Native 'npm.cmd' @('run', 'build')
    Run-Native 'npm.cmd' @('test')
    Run-Native 'cargo' @('test', '-p', 'sbp-core', '-p', 'sbp-runtime', '-p', 'sbp-portable', '--locked')
    Run-Native 'cargo' @('check', '-p', 'sbp-app', '--locked')
    foreach ($component in @('transport', 'tun', 'update')) {
        Push-Location "engines/$component"
        try { Run-Native 'go' @('test', '-p', '2', './...') } finally { Pop-Location }
    }
    Run-Native 'npx.cmd' @('playwright', 'test', '--config', 'playwright.local.config.ts')
    if ($Live) {
        $env:SBP_TEST_ENGINE_DIR = (Resolve-Path 'src-tauri/engines').Path
        Run-Native 'cargo' @('test', '-p', 'sbp-runtime', '--test', 'editor_live', '--', '--ignored', '--test-threads=1')
    }
} finally { Pop-Location }
