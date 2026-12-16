# One-time provisioning only. Reuse this key for every subsequent update.
$ErrorActionPreference = 'Stop'
$directory = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'private/sbp-app-android'
if (Test-Path -LiteralPath $directory) { throw 'Android signing directory already exists. Refusing to replace it.' }
$null = New-Item -ItemType Directory -Path $directory
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $directory '/inheritance:r' '/grant:r' "*${sid}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE) { throw 'Could not restrict the signing directory ACL.' }

$bytes = New-Object byte[] 48
$random = [Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $random.GetBytes($bytes)
    $env:SBP_KEYTOOL_PASS = [Convert]::ToBase64String($bytes)
    $protected = ConvertTo-SecureString $env:SBP_KEYTOOL_PASS -AsPlainText -Force
    ConvertFrom-SecureString $protected | Set-Content -Encoding Ascii -NoNewline -LiteralPath (Join-Path $directory 'password.dpapi')
    & keytool.exe -genkeypair -keystore (Join-Path $directory 'release.p12') -storetype PKCS12 -alias sbp-app -keyalg RSA -keysize 4096 -validity 12000 -dname 'CN=SBP App Android' -storepass:env SBP_KEYTOOL_PASS -keypass:env SBP_KEYTOOL_PASS
    if ($LASTEXITCODE) { throw 'Could not generate the Android signing key.' }
} finally {
    $env:SBP_KEYTOOL_PASS = $null
    [Array]::Clear($bytes, 0, $bytes.Length)
    $random.Dispose()
    if ($protected) { $protected.Dispose() }
}
