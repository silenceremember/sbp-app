$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$engineDir = Join-Path $projectRoot 'src-tauri/engines'
$stagingDir = Join-Path $projectRoot 'artifacts/downloads'
New-Item -ItemType Directory -Force -Path $engineDir, $stagingDir | Out-Null
$downloads = @(
    @{ Name = 'xray'; Url = 'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-windows-64.zip'; SHA256 = '1262522266337b824f07beb8e1375786b437683b3890105469088f8e17e0a69d'; Binary = 'xray.exe' },
    @{ Name = 'sing-box'; Url = 'https://github.com/SagerNet/sing-box/releases/download/v1.14.4/sing-box-1.14.4-windows-amd64.zip'; SHA256 = '99185d75d314a07dbba4a130c8ad986cbeb629a07927975636b341ca61f991df'; Binary = 'sing-box.exe' }
)
foreach ($item in $downloads) {
    $receiptPath = Join-Path $engineDir ($item.Name + '.receipt.json')
    $installedBinary = Join-Path $engineDir $item.Binary
    if ((Test-Path -LiteralPath $receiptPath) -and (Test-Path -LiteralPath $installedBinary)) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        $geoReady = $true
        if ($item.Name -eq 'xray') {
            foreach ($name in 'geoip.dat', 'geosite.dat') {
                $file = Join-Path $engineDir $name
                if (!(Test-Path -LiteralPath $file) -or $receipt.assets.$name -ne (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash) { $geoReady = $false }
            }
        }
        if ($geoReady -and $receipt.version -eq 2 -and $receipt.archive -eq $item.SHA256 -and $receipt.binary -eq (Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash -and ($item.Name -ne 'sing-box' -or (Test-Path (Join-Path $engineDir 'libcronet.dll')))) {
            Write-Host "$($item.Name): cached"
            continue
        }
    }
    $archive = Join-Path $stagingDir ($item.Name + '.zip')
    if (!(Test-Path -LiteralPath $archive)) { Invoke-WebRequest -Uri $item.Url -OutFile $archive }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $item.SHA256) { throw "Checksum failed: $($item.Name)" }
    $expanded = Join-Path $stagingDir $item.Name
    Expand-Archive -LiteralPath $archive -DestinationPath $expanded -Force
    $binary = @(Get-ChildItem -LiteralPath $expanded -Filter $item.Binary -Recurse -File)
    if ($binary.Count -ne 1) { throw "Expected one executable: $($item.Name)" }
    Copy-Item -LiteralPath $binary[0].FullName -Destination (Join-Path $engineDir $item.Binary) -Force
    Get-ChildItem -LiteralPath $expanded -Filter '*.dll' -Recurse -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $engineDir $_.Name) -Force }
    Get-ChildItem -LiteralPath $expanded -File -Recurse | Where-Object { $_.Name -match '^(LICENSE|COPYING|NOTICE)' } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $engineDir ($item.Name + '-' + $_.Name)) -Force }
    $assets = @{}
    if ($item.Name -eq 'xray') {
        # Use the geodata bundled in the same pinned upstream archive as Xray.
        foreach ($name in 'geoip.dat', 'geosite.dat') {
            $source = Join-Path $binary[0].DirectoryName $name
            Copy-Item -LiteralPath $source -Destination (Join-Path $engineDir $name) -Force
            $assets[$name] = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
        }
    }
    @{ version = 2; assets = $assets; archive = $item.SHA256; binary = (Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash } | ConvertTo-Json | Set-Content -LiteralPath $receiptPath
}
Push-Location (Join-Path $projectRoot 'engines/transport')
try {
    $env:CGO_ENABLED = '0'
    $fingerprint = @(& go version; (Get-FileHash -LiteralPath $PSCommandPath).Hash; Get-ChildItem -Recurse -File | Where-Object { $_.Extension -eq '.go' -or $_.Name -in @('go.mod', 'go.sum') } | Sort-Object FullName | ForEach-Object { (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }) -join ':'
    $receiptPath = Join-Path $engineDir 'transport.receipt.json'
    $binaryPath = Join-Path $engineDir 'sbp-transport.exe'
    $cached = $false
    if ((Test-Path -LiteralPath $receiptPath) -and (Test-Path -LiteralPath $binaryPath)) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        $cached = $receipt.sources -eq $fingerprint -and $receipt.binary -eq (Get-FileHash -LiteralPath $binaryPath -Algorithm SHA256).Hash
    }
    if (!$cached) {
        # v0.5.3 disables certificate verification on the room APIs and
        # Telemost signalling. Keep Go's shared module cache immutable.
        $upstream = & go list -mod=readonly -f '{{.Module.Dir}}' whitelist-bypass/relay/pion/headless-joiner-common
        if ($LASTEXITCODE -ne 0) { throw 'Unable to locate the pinned transport sources' }
        $stage = New-Item -ItemType Directory -Path (Join-Path $stagingDir ([guid]::NewGuid().ToString()))
        $utf8 = [System.Text.UTF8Encoding]::new($false)
        try {
            Copy-Item -LiteralPath (Join-Path $upstream 'relay') -Destination $stage.FullName -Recurse
            Copy-Item -LiteralPath (Join-Path $upstream 'go.mod') -Destination $stage.FullName
            $joiners = Join-Path $stage.FullName 'relay/pion/headless-joiner-common'
            foreach ($name in 'telemost_joiner.go','bitrix_joiner.go') {
                $source = Join-Path $joiners $name
                $code = [IO.File]::ReadAllText($source)
                $pattern = 'InsecureSkipVerify:\s*true,'
                $expected = if ($name -eq 'telemost_joiner.go') { 2 } else { 1 }
                if ([regex]::Matches($code,$pattern).Count -ne $expected) { throw "Review TLS defaults in $name" }
                (Get-Item -LiteralPath $source).IsReadOnly = $false
                [IO.File]::WriteAllText($source, ($code -replace $pattern,'InsecureSkipVerify: false,'), $utf8)
            }
            $mod = Join-Path $stage.FullName 'build.mod'
            Copy-Item -LiteralPath 'go.mod' -Destination $mod
            Copy-Item -LiteralPath 'go.sum' -Destination (Join-Path $stage.FullName 'build.sum')
            go mod edit "-modfile=$mod" "-replace=whitelist-bypass=../../artifacts/downloads/$($stage.Name)"
            if ($LASTEXITCODE -ne 0) { throw 'Unable to configure the transport build' }
            go build "-modfile=$mod" -mod=readonly -trimpath -ldflags '-s -w' -o $binaryPath ./cmd/linker-bypass
            if ($LASTEXITCODE -ne 0) { throw 'Transport build failed' }
        } finally {
            if ((Resolve-Path -LiteralPath $stage.FullName).Path -eq $stage.FullName -and
                $stage.Parent.FullName -eq (Resolve-Path -LiteralPath $stagingDir).Path -and
                $stage.Name -match '^[0-9a-f-]{36}$') {
                Remove-Item -LiteralPath $stage.FullName -Force -Recurse
            }
        }
        @{ sources = $fingerprint; binary = (Get-FileHash -LiteralPath $binaryPath -Algorithm SHA256).Hash } | ConvertTo-Json | Set-Content -LiteralPath $receiptPath
    } else { Write-Host 'AWG/Whitelist Bypass transport: cached' }
    Get-ChildItem -File -Filter '*LICENSE.txt' | ForEach-Object {
        $target = Join-Path $engineDir $_.Name
        if (!(Test-Path -LiteralPath $target) -or (Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $_.FullName).Hash) {
            Copy-Item -LiteralPath $_.FullName -Destination $target -Force
        }
        (Get-Item -LiteralPath $target).IsReadOnly = $false
    }
} finally { Pop-Location }
Push-Location (Join-Path $projectRoot 'engines/tun')
try {
    $env:CGO_ENABLED = '0'
    $fingerprint = @(& go version; 'with_gvisor,with_clash_api'; Get-ChildItem -File | Where-Object { $_.Extension -eq '.go' -or $_.Name -in @('go.mod','go.sum') } | Sort-Object Name | ForEach-Object { (Get-FileHash -LiteralPath $_.FullName).Hash }) -join ':'
    $receiptPath = Join-Path $engineDir 'tun.receipt.json'
    $binaryPath = Join-Path $engineDir 'sbp-tun.exe'
    $cached = $false
    if ((Test-Path -LiteralPath $receiptPath) -and (Test-Path -LiteralPath $binaryPath)) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        $cached = $receipt.sources -eq $fingerprint -and $receipt.binary -eq (Get-FileHash -LiteralPath $binaryPath).Hash
    }
    if (!$cached) {
        go build -p 2 -mod=readonly -tags with_gvisor,with_clash_api -trimpath -ldflags '-s -w' -o $binaryPath .
        if ($LASTEXITCODE -ne 0) { throw 'TUN helper build failed' }
        @{ sources = $fingerprint; binary = (Get-FileHash -LiteralPath $binaryPath).Hash } | ConvertTo-Json | Set-Content -LiteralPath $receiptPath
    } else { Write-Host 'Windows TUN: cached' }
} finally { Pop-Location }
Write-Host "Protocol engines ready: $engineDir"
Push-Location (Join-Path $projectRoot 'engines/update')
try {
    $key = Get-Content -LiteralPath (Join-Path $projectRoot 'release/update-key.json') -Raw | ConvertFrom-Json
    $binaryPath = Join-Path $engineDir 'sbp-update.exe'
    $receiptPath = Join-Path $engineDir 'update.receipt.json'
    $fingerprint = @(& go version; $key.public_key; Get-ChildItem -File -Filter '*.go' | Sort-Object Name | ForEach-Object { (Get-FileHash -LiteralPath $_.FullName).Hash }) -join ':'
    $cached = $false
    if ((Test-Path -LiteralPath $receiptPath) -and (Test-Path -LiteralPath $binaryPath)) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        $cached = $receipt.sources -eq $fingerprint -and $receipt.binary -eq (Get-FileHash -LiteralPath $binaryPath).Hash
    }
    if (!$cached) {
        go build -trimpath -ldflags "-s -w -X main.trustedKey=$($key.public_key)" -o $binaryPath .
        if ($LASTEXITCODE -ne 0) { throw 'Updater build failed' }
        @{ sources = $fingerprint; binary = (Get-FileHash -LiteralPath $binaryPath).Hash } | ConvertTo-Json | Set-Content -LiteralPath $receiptPath
    } else { Write-Host 'Windows updater: cached' }
} finally { Pop-Location }
