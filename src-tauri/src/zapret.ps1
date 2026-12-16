# Embedded in SBP App. The trusted release is verified both before the strategy
# picker and after elevation. Batch files supply data only, never shell commands.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression

function Read-SbpText($archive, $name) {
    $item = $archive.GetEntry('zapret-discord-youtube-{VERSION}/' + $name)
    if (!$item -or $item.Length -gt 262144) { throw 'Unexpected profile format' }
    $reader = [IO.StreamReader]::new($item.Open())
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Open-SbpArchive([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
    if ($bytes.Length -ne {SIZE} -or $digest -ne '{SHA256}') { throw 'Invalid package' }
    $stream = [IO.MemoryStream]::new($bytes, $false)
    try { return [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read) }
    catch { $stream.Dispose(); throw }
}

function Get-SbpResources($zip) {
    $prefix = 'zapret-discord-youtube-{VERSION}/'
    $files = @{}
    $size = 0
    if ($zip.Entries.Count -gt 256) { throw 'Unexpected archive layout' }
    foreach ($entry in $zip.Entries) {
        if (!$entry.FullName.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
        $name = $entry.FullName.Substring($prefix.Length)
        if ($name -cnotmatch '^(bin/(winws2\.exe|cygwin1\.dll|WinDivert\.dll|WinDivert64\.sys|[a-zA-Z0-9_]+\.bin)|lua/(blobs|zapret-lib|zapret-antidpi|wssize-compensate|wssize-retry|quic-upgrade)\.lua|lists/(list-exclude|ipset-exclude)\.txt)\z') { continue }
        $size += $entry.Length
        if (!$entry.Length -or $size -gt 64MB -or $files.ContainsKey($name)) { throw 'Invalid component resources' }
        $files.Add($name, $entry)
    }
    foreach ($name in 'bin/winws2.exe','bin/cygwin1.dll','bin/WinDivert.dll','bin/WinDivert64.sys','lua/blobs.lua','lua/zapret-lib.lua','lua/zapret-antidpi.lua','lists/list-exclude.txt','lists/ipset-exclude.txt') {
        if (!$files.ContainsKey($name)) { throw 'Incomplete component' }
    }
    $blobs = Read-SbpText $zip 'lua/blobs.lua'
    foreach ($blob in [regex]::Matches($blobs, '[a-zA-Z0-9_]+\.bin')) {
        if (!$files.ContainsKey('bin/' + $blob.Value)) { throw 'Missing profile resource' }
    }
    return $files
}

function Get-SbpYouTube($zip) {
    $service = Read-SbpText $zip 'service.bat'
    # Only the standard built-in YouTube mode. No service/update commands.
    $options = [regex]::Match($service, '(?m)^set \x22YoutubeWSOptions=(--[^\r\n]+)\x22\r?$').Groups[1].Value
    $profile = [regex]::Match($service, '(?m)^set \x22YoutubeWSProfile=(--[^\r\n]+)\x22\r?$').Groups[1].Value
    $actions = [regex]::Match($service, '(?m)^call :youtube_ws_mode ws-disorder \x22([^\x22]+)\x22').Groups[1].Value
    if (!$options -or !$profile -or !$actions) { throw 'Missing YouTube profile' }
    return @{ Options = $options; Profile = $profile.Replace('%YoutubeWSActions%', $actions) }
}

# Allow only the options used by the supported strategy families. EXP defines
# a zero-filled constant. No other inline Lua expressions are accepted.
$sbpAllowed = [regex]::new('^--(?:' + (@(
    'lua-init=\x22zero256=string\.rep\(string\.char\(0\),256\)\x22'
    'new|template=[ih]|import=[ih]|blob=zero4:0x[0-9A-Fa-f]+'
    'name=(\x22(Domain Quic|Domain TLS|Discord Voice|Discord Media|Youtube|Googlevideo)\x22|GooglevideoWS)'
    '(wf-tcp-out|wf-udp-out|filter-tcp|filter-udp)=[0-9,-]+'
    '(ipcache-hostname|ipcache-lifetime|wf-tcp-empty)=[0-9]+'
    'filter-l7=(discord|quic)|hostlist-domains=(discord\.media|googlevideo\.com)'
    '(hostlist|hostlist-exclude|ipset-exclude)=\x22\.\.\\lists\\(list-(general|google|exclude)|ipset-exclude)\.txt\x22'
    '(payload|out-range|in-range|lua-desync)=[a-zA-Z0-9+,.:=_-]+'
) -join '|') + ')\z')

function Test-SbpArguments($arguments, $files) {
    if ($arguments.Length -gt 28000 -or $arguments -match '[%\r\n]|--ipset=|-user\.txt|GameFilter') { throw 'Invalid profile' }
    foreach ($token in ($arguments -split '\s+(?=--)')) {
        if ($token -cmatch '^--lua-init=@\x22\.\.\\lua\\([a-z0-9-]+\.lua)\x22$') {
            if (!$files.ContainsKey('lua/' + $Matches[1])) { throw 'Missing Lua module' }
        } elseif (!$sbpAllowed.IsMatch($token)) { throw 'Unsupported argument' }
    }
}

function Get-SbpArguments($text, $files, $ws, $discord, $youtube) {
    if (!$discord -and !$youtube) { throw 'No target selected' }
    $raw = $text.Substring($text.IndexOf('--wf-tcp-out='))
    $raw = ($raw -replace '\^\s*\r?\n', ' ').Trim()
    $raw = $raw.Replace('%LISTS%', '..\lists\').Replace('%LUA%', '..\lua\')
    $raw = $raw -replace '\s+--(hostlist|ipset)(-exclude)?=\x22\.\.\\lists\\(list|ipset)-(general|exclude)-user\.txt\x22', ''
    $raw = $raw.Replace(',%GameFilterTCP%', '').Replace(',%GameFilterUDP%', '')
    if (!$discord) {
        $raw = $raw.Replace(',2053,2083,2087,2096,8443', '').Replace(',19294-19344,50000-50100', '')
    }
    if ($youtube -and ($youtube.Split(',') -contains 'googlevideo.com')) {
        $raw = $raw.Replace(' --ipcache-hostname=1 ', ' ')
        $raw = $raw.Replace('%YoutubeWSOptions%', $ws.Options).Replace('%YoutubeWSProfile%', $ws.Profile)
    } else {
        $raw = $raw.Replace('%YoutubeWSOptions%', '').Replace('%YoutubeWSProfile%', '')
    }

    $found = @{}
    $profiles = foreach ($section in ($raw -split '\s+--new\s+')) {
        if ($section.StartsWith('--wf-tcp-out=') -and $section.Contains('--template=i ')) {
            $found['i'] = $true
            $section
        } elseif ($section.StartsWith('--template=h ')) {
            $found['h'] = $true
            $section
        } elseif ($section -match '^--name=\x22Domain (Quic|TLS)\x22 ') {
            $found[$Matches[1]] = $true
            if ($section -notmatch '--hostlist=\x22\.\.\\lists\\list-general\.txt\x22') { throw 'Missing domain restriction' }
            # ALT5 combines the general and YouTube lists in one TLS section.
            if (!$youtube) { $section = $section -replace '\s+--hostlist=\x22\.\.\\lists\\list-google\.txt\x22', '' }
            $section
        } elseif ($section -match '^--name=\x22Discord Media\x22 ') {
            if ($discord -and ($discord.Split(',') -contains 'discord.media')) {
                if (!$section.Contains('--hostlist-domains=discord.media ')) { throw 'Missing media restriction' }
                $section
            }
        } elseif ($discord -and $section -match '^--name=\x22Discord Voice\x22 ') {
            # Generic STUN and unknown payloads can include unrelated calls.
            $onlyVoice = $section -replace '--filter-l7=discord,stun(,unknown)?', '--filter-l7=discord'
            $onlyVoice = $onlyVoice.Replace('--payload=discord_ip_discovery,stun', '--payload=discord_ip_discovery')
            $onlyVoice = $onlyVoice -replace '\s+(--out-range=\S+\s+)?--payload=(stun|unknown)\s+.*$', ''
            if (!$onlyVoice.Contains('--filter-l7=discord ') -or !$onlyVoice.Contains('--payload=discord_ip_discovery ')) { throw 'Missing voice restriction' }
            $onlyVoice
        } elseif ($youtube -and $section -match '^--name=\x22Youtube\x22 ') {
            if ($section -notmatch '--hostlist=\x22\.\.\\lists\\list-google\.txt\x22') { throw 'Missing YouTube restriction' }
            $section
        } elseif ($youtube -and $section -match '^--name=(GooglevideoWS|\x22Googlevideo\x22) ') {
            if ($youtube.Split(',') -contains 'googlevideo.com') {
                if (!$section.Contains('--hostlist-domains=googlevideo.com ')) { throw 'Missing video restriction' }
                $section
            }
        }
        # The catch-all IP and game profiles are deliberately excluded.
    }
    if (!$found.i -or !$found.h -or !$found.Quic -or !$found.TLS) { throw 'Incomplete strategy' }
    $arguments = $profiles -join ' --new '
    Test-SbpArguments $arguments $files
    return $arguments
}

# Preflight runs without admin rights. Read the central directory once, then
# verify all supported service selections in memory. Emit only compatible names.
function Get-SbpStrategies([byte[]]$bytes, $discord, $youtube) {
    if (!$discord -or !$youtube) { throw 'Both reference lists are required' }
    $zip = Open-SbpArchive $bytes
    try {
        $files = Get-SbpResources $zip
        $ws = Get-SbpYouTube $zip
        $seen = @{}
        foreach ($entry in $zip.Entries) {
            $name = $entry.Name
            if ($name -cnotmatch '^general( \([A-Z0-9 -]+\))?\.bat\z' -or
                $entry.FullName -cne ('zapret-discord-youtube-{VERSION}/' + $name)) { continue }
            if ($seen.ContainsKey($name)) { throw 'Duplicate profile' }
            try {
                $text = Read-SbpText $zip $name
                $null = Get-SbpArguments $text $files $ws $discord ''
                $null = Get-SbpArguments $text $files $ws '' $youtube
                $null = Get-SbpArguments $text $files $ws $discord $youtube
            } catch { continue }
            $seen[$name] = $true
        }
        if (!$seen.Count) { throw 'No compatible strategies' }
        return $seen.Keys | Sort-Object
    } finally { $zip.Dispose() }
}

# The local files are a bounded snapshot, never executable input. Read the
# same length-prefixed UTF-8 fields on both sides of the elevation boundary.
function Read-SbpRuleField($reader) {
    $length = $reader.ReadUInt32()
    if ($length -gt 262144) { throw 'Oversized rule field' }
    $data = $reader.ReadBytes([int]$length)
    if ($data.Length -ne $length) { throw 'Truncated rule field' }
    return [Text.UTF8Encoding]::new($false, $true).GetString($data)
}

function Read-SbpDomains($reader) {
    $list = Read-SbpRuleField $reader
    if ($list.Length -eq 0) { return '' }
    $domains = $list.Split(',')
    if ($domains.Length -gt 4096) { throw 'Too many domains' }
    $label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    $hostPattern = [regex]::new('^(?:' + $label + '\.)+(?=[^.]*[a-z])' + $label + '\z')
    foreach ($domain in $domains) {
        if ($domain.Length -gt 253 -or !$hostPattern.IsMatch($domain)) { throw 'Invalid domain' }
    }
    return $list
}

function Read-SbpRules($reader) {
    $text = Read-SbpRuleField $reader
    if ($text -cmatch '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]' -or !$text.Contains('--wf-tcp-out=')) {
        throw 'Invalid strategy'
    }
    $discord = Read-SbpDomains $reader
    $youtube = Read-SbpDomains $reader
    if (!$discord -and !$youtube) { throw 'No target selected' }
    return @{ Text = $text; Discord = $discord; YouTube = $youtube }
}

function Expand-SbpComponent([byte[]]$bytes, $root, $discord, $youtube, $text) {
    $zip = Open-SbpArchive $bytes
    try {
        $files = Get-SbpResources $zip
        $ws = Get-SbpYouTube $zip
        $arguments = Get-SbpArguments $text $files $ws $discord $youtube
        foreach ($folder in 'bin', 'lists', 'lua') {
            [void][IO.Directory]::CreateDirectory([IO.Path]::Combine($root, $folder))
        }
        foreach ($item in $files.GetEnumerator()) {
            $dest = [IO.Path]::Combine($root, $item.Key)
            $source = $item.Value.Open()
            try {
                $file = [IO.File]::Open($dest, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
                try { $source.CopyTo($file) } finally { $file.Dispose() }
            } finally { $source.Dispose() }
        }
    } finally { $zip.Dispose() }
    $all = ($discord + ',' + $youtube).Trim(',')
    [IO.File]::WriteAllLines([IO.Path]::Combine($root, 'lists\list-general.txt'), $all.Split(','), [Text.Encoding]::ASCII)
    if ($youtube) {
        [IO.File]::WriteAllLines([IO.Path]::Combine($root, 'lists\list-google.txt'), $youtube.Split(','), [Text.Encoding]::ASCII)
    }
    return $arguments
}

# Elevated entry point. Anonymous pipe credentials prevent impersonation.
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '{PIPE}', [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Anonymous)
try {
    $pipe.Connect(10000)
    $reader = [IO.BinaryReader]::new($pipe, [Text.Encoding]::UTF8, $true)
    try {
        $bytes = $reader.ReadBytes({SIZE})
        $rules = Read-SbpRules $reader
    } finally { $reader.Dispose() }
} catch { $pipe.Dispose(); throw }

# The fresh working directory is under the system Program Files ACL. Neither
# the cache nor any previous extraction can supply a DLL or Lua file.
$base = [Environment]::GetFolderPath('ProgramFiles')
if (!$base -or ![IO.Directory]::Exists($base)) { throw 'Missing Program Files' }
$root = [IO.Path]::Combine($base, 'SBP-Zapret-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
try {
    $parameters = Expand-SbpComponent $bytes $root $rules.Discord $rules.YouTube $rules.Text
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.FileName = [IO.Path]::Combine($root, 'bin\winws2.exe')
    $start.WorkingDirectory = [IO.Path]::Combine($root, 'bin')
    $start.Arguments = $parameters
    $start.EnvironmentVariables.Clear()
    $system = [Environment]::SystemDirectory
    $start.EnvironmentVariables['SystemRoot'] = [IO.Path]::GetDirectoryName($system)
    $start.EnvironmentVariables['WINDIR'] = $start.EnvironmentVariables['SystemRoot']
    $start.EnvironmentVariables['PATH'] = $system
    $start.EnvironmentVariables['TEMP'] = $root
    $start.EnvironmentVariables['TMP'] = $root
    $child = [Diagnostics.Process]::Start($start)
    try {
        if ($child.WaitForExit(1200)) { throw 'Zapret did not start' }
        $pipe.WriteByte(1)
        $closed = $pipe.ReadAsync([byte[]]::new(1), 0, 1)
        while (!$child.WaitForExit(200) -and !$closed.IsCompleted) {}
    } finally {
        if (!$child.HasExited) { $child.Kill(); $child.WaitForExit() }
        $child.Dispose()
    }
} finally {
    try { [IO.Directory]::Delete($root, $true) } finally { $pipe.Dispose() }
}
