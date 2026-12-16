# Windows PowerShell 5.1 and PowerShell 7. Validate preflight and staging.
# No process, service or driver from the archive is started.
param([string]$Archive = $env:SBP_ZAPRET_TEST_ZIP)
if (!$Archive) { throw 'Set SBP_ZAPRET_TEST_ZIP to the original 2.0.0 ZIP or pass -Archive.' }
$Source = Join-Path $PSScriptRoot '../src-tauri/src/zapret.ps1'
$ErrorActionPreference = 'Stop'
$Archive = (Resolve-Path -LiteralPath $Archive).Path
$bytes = [IO.File]::ReadAllBytes($Archive)
$sha256='d684dd566ff286a4c4fc5615e06455058859f01e98142e2853468a9509ac3d70'
if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $sha256) { throw 'Fixture is not the expected test release' }
$code = [IO.File]::ReadAllText($Source)
if ($code.Contains([char]34)) { throw 'Double quote is not allowed in embedded command' }
$marker = $code.IndexOf('# Elevated entry point.')
if ($marker -lt 0) { throw 'Missing entry point marker' }
$preflight = $code.Substring(0,$marker).Replace('{VERSION}', '2.0.0').Replace('{SIZE}', '1795254').Replace('{SHA256}', $sha256)
. ([scriptblock]::Create($preflight))

function Read-Packet($strategy, $discord, $youtube, $cut=0) {
  $ms = [IO.MemoryStream]::new()
  $writer = [IO.BinaryWriter]::new($ms)
  $reader = [IO.BinaryReader]::new($ms, [Text.Encoding]::UTF8, $true)
  try {
    foreach ($value in $strategy,$discord,$youtube) {
      if ($value -is [string]) { $value = [Text.Encoding]::UTF8.GetBytes($value) }
      $writer.Write([uint32]$value.Length)
      $writer.Write([byte[]]$value)
    }
    $ms.SetLength($ms.Length - $cut)
    $ms.Position=0
    return Read-SbpRules $reader
  } finally { $reader.Dispose(); $writer.Dispose(); $ms.Dispose() }
}

function Reject([string]$name,[scriptblock]$read) {
  try { $null = & $read } catch { $script:rejected++; return }
  throw ('Accepted invalid data: ' + $name)
}

$script:rejected=0
$zip = Open-SbpArchive $bytes
try {
  $files=Get-SbpResources $zip
  $ws=Get-SbpYouTube $zip
  $strategy=Read-SbpText $zip 'general (ALT12).bat'
  $discord='discord.com,discord.media'
  $youtube='youtube.com,googlevideo.com'
  $names=Get-SbpStrategies $bytes $discord $youtube
  if ($names.Count -ne 24) { throw 'Unexpected release' }
  foreach ($name in $names) {
    $text=Read-SbpText $zip $name
    foreach ($mode in 1,2,3) {
      $d=if ($mode -band 1) {$discord} else {''}
      $y=if ($mode -band 2) {$youtube} else {''}
      $packet=Read-Packet $text $d $y
      if ($packet.Text -cne $text -or $packet.Discord -cne $d -or $packet.YouTube -cne $y) { throw 'Unexpected packet contents' }
      $actual = Get-SbpArguments $packet.Text $files $ws $packet.Discord $packet.YouTube
      if ($actual -cne (Get-SbpArguments $text $files $ws $d $y)) { throw 'Profile packet differs' }

      # Removing a domain from the editor must not retain its dedicated section.
      $d = if ($mode -band 1) { 'one.example.org' } else { '' }
      $y = if ($mode -band 2) { 'two.example.org' } else { '' }
      $edited = Read-Packet $text $d $y
      $actual = Get-SbpArguments $edited.Text $files $ws $edited.Discord $edited.YouTube
      if ($actual.Contains('discord.media') -or $actual.Contains('googlevideo.com')) { throw 'Retained removed domain' }
    }
  }

  # Check the final on-disk input as well as the parser. No process is started.
  $sandbox = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../artifacts'))
  $name = 'rules-fixture-' + [guid]::NewGuid().ToString('N')
  $root = Join-Path $sandbox $name
  $created = New-Item -ItemType Directory -Path $root
  try {
    $packet = Read-Packet $strategy 'one.example.org,sub.example.org' 'two.example.org'
    $expected = Get-SbpArguments $packet.Text $files $ws $packet.Discord $packet.YouTube
    $argsWritten = Expand-SbpComponent $bytes $root $packet.Discord $packet.YouTube $packet.Text
    if ($expected -cne $argsWritten) { throw 'Strategy changed while staging' }
    $general = [IO.File]::ReadAllLines((Join-Path $root 'lists/list-general.txt'))
    $video = [IO.File]::ReadAllLines((Join-Path $root 'lists/list-google.txt'))
    if (($general -join ',') -cne 'one.example.org,sub.example.org,two.example.org' -or
        ($video -join ',') -cne 'two.example.org') { throw 'Staged lists do not match user files' }
  } finally {
    $resolved = (Resolve-Path -LiteralPath $created.FullName).Path
    if ((Split-Path -Parent $resolved) -ne $sandbox -or (Split-Path -Leaf $resolved) -ne $name) {
      throw 'Unexpected fixture directory'
    }
    Remove-Item -Recurse -Force -LiteralPath $resolved
  }

  $valid253 = ((('a'*63 + '.') * 3) + ('z' * 61))
  $validDomain = 'a-b.a-b,example.co.uk,a2.b9,0.xn--p1ai,'+$valid253
  $valid = Read-Packet $strategy $validDomain ''
  if ($valid.Discord -cne $validDomain -or $valid.YouTube -cne '') {throw 'Boundary domain failed'}
  $max = '--wf-tcp-out=' + ('0'*(262144-'--wf-tcp-out='.Length))
  $null=Read-Packet $max 'd.io' ('a.x,'*4095+'z.x')
  foreach ($badDomain in @(
    'domain', 'no spaces.com', 'foo.bar.', '.bar', '-x.bar','x-.bar', 'x.-bar', 'x.bar-','x..bar',
    'foo.bar,,foo.bar','foo.bar,','127.0.0.1','www.123','*.foo.com','UPPER.case','https://foo.com',
    ('a.x' + [char]10), ('a.x' + [char]0),('a.' + [char]0x410),
    ('a'*64+'.x'), ($valid253+'x'), ('a.x,'*4096 + 'a.b')
  )) { Reject 'domain' { Read-Packet $strategy 'a.b' $badDomain } }
  Reject 'no domains' { Read-Packet $strategy '' '' }
  Reject 'bad UTF-8' { Read-Packet ([byte[]]([Text.Encoding]::UTF8.GetBytes($strategy) + 255)) 'a.x' '' }
  Reject 'bad UTF-8 on list' { Read-Packet $strategy ([byte[]](255,254)) '' }
  Reject 'too long strategy' { Read-Packet ($max+'x') 'a.b' '' }
  Reject 'NUL in strategy' { Read-Packet ($strategy + [char]0) 'a.b' '' }
  Reject 'empty strategy' { Read-Packet '' 'a.b' '' }
  Reject 'truncated size' { Read-Packet $strategy 'a.b' '' 1 }
  Reject 'truncated list' { Read-Packet $strategy 'a.b' 'a.b' 1 }
  Reject 'truncated first field' { Read-Packet $strategy 'a.b' '' 13 }
  Reject 'unsupported command' {
    $bad=Read-Packet ($strategy.Replace('--wf-tcp-out=', '--wf-tcp-out=10 --not-supported=')) 'a.b' ''
    Get-SbpArguments $bad.Text $files $ws $bad.Discord $bad.YouTube
  }
  Write-Output ('Success on PowerShell ' + $PSVersionTable.PSVersion + '. ' + ($names.Count*3) + ' strategy selections with original and edited domains, ' + $script:rejected + ' rejections.')
} finally { $zip.Dispose() }
