<#
.SYNOPSIS
  Sync connector-plugin config blocks from DSH desktop cordis.patch.yml into routes/<route>.yml
  based on routes/channels.json. With -Discover, automatically detects newly installed
  `dsh-connect-*` plugins in cordis.patch.yml and registers them in channels.json.
#>
[CmdletBinding()]
param(
    [string]$DesktopHome = $(if ($env:NEON_DSH_DESKTOP_HOME) { $env:NEON_DSH_DESKTOP_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
    [string]$RoutesDir = $(if ($env:NEON_DSH_ROUTES) { $env:NEON_DSH_ROUTES } else { '' }),
    [string]$DesktopPatch,
    [string]$HeadlessPatch,
    [switch]$Discover,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

if (-not $RoutesDir) {
    $RoutesDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'routes'
    if (-not $RoutesDir -or $RoutesDir -eq 'routes') {
        $RoutesDir = Join-Path (Split-Path -Parent (Split-Path -Parent $PSCommandPath)) 'routes'
    }
}
if (-not $DesktopPatch) {
    $DesktopPatch = Join-Path $DesktopHome 'profiles\desktop\cordis.patch.yml'
}
if (-not (Test-Path -LiteralPath $DesktopPatch)) { throw "Desktop patch not found: $DesktopPatch" }
if (-not (Test-Path -LiteralPath $RoutesDir)) { throw "Routes dir not found: $RoutesDir" }
if (-not $HeadlessPatch) {
    $HeadlessPatch = Join-Path $DesktopHome 'profiles\headless\cordis.patch.yml'
}

$source = [IO.File]::ReadAllText($DesktopPatch, [Text.Encoding]::UTF8)
if ($source.Length -gt 0 -and $source[0] -eq [char]0xFEFF) { $source = $source.Substring(1) }
$srcLines = $source -split "`r?`n"

function Get-LineIndent {
    param([string]$Line)
    return ($Line.Length - $Line.TrimStart().Length)
}

# Drop a common leading indent so a nested block can be re-emitted at column 0.
function Remove-BlockIndent {
    param([string[]]$Lines, [int]$BaseIndent = 0)
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($item in @($Lines)) {
        $line = [string]$item
        if ($line.Trim() -eq '') { $out.Add(''); continue }
        $cut = 0
        while ($cut -lt $BaseIndent -and $cut -lt $line.Length -and ($line[$cut] -eq ' ' -or $line[$cut] -eq "`t")) { $cut++ }
        $out.Add($line.Substring($cut))
    }
    return @($out)
}

# `- insert:` block ranges (cordis patch format) in a route/patch document.
function Get-InsertRanges {
    param([string[]]$Lines)
    $ranges = @()
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match '^(\s*)- insert:\s*(#.*)?$') {
            $ind = $Matches[1].Length
            $end = $Lines.Count
            for ($j = $i + 1; $j -lt $Lines.Count; $j++) {
                if ($Lines[$j].Trim() -eq '') { continue }
                if ((Get-LineIndent $Lines[$j]) -le $ind) { $end = $j; break }
            }
            $ranges += [pscustomobject]@{ Start = $i; End = $end; Indent = $ind }
        }
    }
    return @($ranges)
}

# Extract one `- id:` entry, accepting both a top-level entry and an entry nested under
# `- insert:` (cordis patch format). Returned Lines are normalized to start at column 0
# with `- id: <Id>`, whatever indent the source used.
function Get-EntryBlock {
    param([string[]]$Lines, [string]$Id)
    $esc = [regex]::Escape($Id)
    $start = -1
    $indent = 0
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match "^(\s*)- id:\s*$esc\s*$") {
            $start = $i
            $indent = $Matches[1].Length
            break
        }
    }
    if ($start -lt 0) { return $null }
    $end = $Lines.Count
    for ($i = $start + 1; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match '^(\s*)- ') {
            if ($Matches[1].Length -le $indent) { $end = $i; break }
        }
    }
    $last = $end - 1
    while ($last -gt $start -and ($Lines[$last].Trim() -eq '' -or $Lines[$last].TrimStart().StartsWith('#'))) { $last-- }
    $raw = @($Lines[$start..$last])
    return [pscustomobject]@{
        Start           = $start
        End             = $end
        Indent          = $indent
        WrappedInInsert = [bool]($indent -gt 0)
        Lines           = @(Remove-BlockIndent -Lines $raw -BaseIndent $indent)
    }
}

function Get-TailLines {
    param([string[]]$Lines, [int]$From)
    if ($From -ge $Lines.Count) { return @() }
    $start = $From
    while ($start -lt $Lines.Count -and $Lines[$start].Trim() -eq '') { $start++ }
    if ($start -ge $Lines.Count) { return @() }
    # Keep top-level comments that introduce the following entries.
    while ($start -gt 0 -and $Lines[$start - 1] -match '^#') { $start-- }
    return @($Lines[$start..($Lines.Count - 1)])
}

# Split an existing route file around the plugin entry: Head (before it), Siblings (other
# entries of the same `- insert:` block) and Tail (everything after the entry, comments
# included). WrappedInInsert tells whether the entry sits inside `- insert:`.
function Get-RouteLayout {
    param([string[]]$Lines, [string]$Id)
    $layout = [pscustomobject]@{
        Found           = $false
        WrappedInInsert = $false
        Head            = @()
        Siblings        = @()
        Tail            = @()
        InsertLine      = '- insert:'
    }
    if (-not $Lines -or @($Lines).Count -eq 0) { return $layout }

    $block = Get-EntryBlock -Lines $Lines -Id $Id
    if (-not $block) { return $layout }
    $layout.Found = $true

    $insertRange = $null
    foreach ($r in @(Get-InsertRanges -Lines $Lines)) {
        if ($r.Start -lt $block.Start -and $block.Start -lt $r.End) {
            if (-not $insertRange -or $r.Start -gt $insertRange.Start) { $insertRange = $r }
        }
    }

    if ($insertRange) {
        $layout.WrappedInInsert = $true
        if ($insertRange.Start -gt 0) { $layout.Head = @($Lines[0..($insertRange.Start - 1)]) }
        $rawInsertLine = [string]$Lines[$insertRange.Start]
        $hashIdx = $rawInsertLine.IndexOf('#')
        if ($hashIdx -ge 0) { $layout.InsertLine = '- insert: ' + $rawInsertLine.Substring($hashIdx) }

        $siblings = New-Object System.Collections.Generic.List[string]
        $sibStart = $insertRange.Start + 1
        # Only the lines before our entry; our own entry is rebuilt from $newBlock.
        $sibEnd = $block.Start - 1
        if ($sibEnd -ge $sibStart) {
            for ($i = $sibStart; $i -le $sibEnd; $i++) { $siblings.Add([string]$Lines[$i]) }
        }
        for ($i = $block.End; $i -lt $insertRange.End; $i++) { $siblings.Add([string]$Lines[$i]) }
        while ($siblings.Count -gt 0 -and $siblings[$siblings.Count - 1].Trim() -eq '') { $siblings.RemoveAt($siblings.Count - 1) }
        while ($siblings.Count -gt 0 -and $siblings[0].Trim() -eq '') { $siblings.RemoveAt(0) }
        if ($siblings.Count -gt 0) {
            $layout.Siblings = @(Remove-BlockIndent -Lines @($siblings) -BaseIndent $block.Indent)
        }
        $layout.Tail = @(Get-TailLines -Lines $Lines -From $insertRange.End)
    } else {
        if ($block.Start -gt 0) { $layout.Head = @($Lines[0..($block.Start - 1)]) }
        $layout.Tail = @(Get-TailLines -Lines $Lines -From $block.End)
    }
    return $layout
}

# Tail entry a freshly created route file needs: an agent-default-model patch pointing at
# this connector's provider (plus its first default model when channels.json declares one).
function New-DefaultTailBlock {
    param($Channel)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('- id: agent-default-model')
    $lines.Add('  config:')
    $providerYaml = ([string]$Channel.provider).Replace("'", "''")
    $lines.Add("    provider: '$providerYaml'")
    $modelId = ''
    if ($Channel.defaultModels) {
        $firstModel = @($Channel.defaultModels)[0]
        if ($null -ne $firstModel) {
            if ($firstModel -is [string]) { $modelId = [string]$firstModel }
            elseif ($firstModel.id) { $modelId = [string]$firstModel.id }
        }
    }
    if ($modelId) {
        $modelIdYaml = $modelId.Replace("'", "''")
        $lines.Add("    model: '$modelIdYaml'")
    }
    return @($lines)
}

$regPath = Join-Path $RoutesDir 'channels.json'
$regDoc = if (Test-Path -LiteralPath $regPath) {
    ([IO.File]::ReadAllText($regPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
} else {
    [pscustomobject]@{ version = 1; channels = @() }
}
$channelList = New-Object System.Collections.Generic.List[object]
foreach ($c in @($regDoc.channels)) { $channelList.Add($c) }

# Discover new dsh-connect-* plugins in desktop cordis.patch.yml
$discovered = @()
if ($Discover) {
    $existingIds = @{}
    foreach ($c in $channelList) { if ($c.pluginId) { $existingIds[$c.pluginId] = $true } }
    foreach ($line in $srcLines) {
        # Entries may be top-level or nested under `- insert:` in the desktop patch.
        if ($line -notmatch '^\s*- id:\s*(dsh-connect-[a-zA-Z0-9_-]+)\s*$') { continue }
        $pluginName = $Matches[1]
        if ($existingIds.ContainsKey($pluginName)) { continue }
        $routeSlug = ($pluginName -replace '^dsh-connect-', '').ToLowerInvariant()
        $pkgDir = Join-Path $DesktopHome "profiles\desktop\node_modules\$pluginName"
        $entryRel = 'lib/index.js'
        $pkgJsonPath = Join-Path $pkgDir 'package.json'
        if (Test-Path -LiteralPath $pkgJsonPath) {
            try {
                $pkgObj = ([IO.File]::ReadAllText($pkgJsonPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
                if ($pkgObj.main) { $entryRel = ([string]$pkgObj.main).TrimStart('./').TrimStart('.\') }
            } catch {}
        }
        if (-not (Test-Path -LiteralPath (Join-Path $pkgDir $entryRel))) { continue }
        $newCh = [pscustomobject]@{
            route = $routeSlug
            displayName = $routeSlug
            provider = $routeSlug
            kind = 'connector'
            pluginId = $pluginName
            pluginPackage = $pluginName
            priority = 30 + $discovered.Count
            autoEligible = $true
            supportsContextOverride = $true
            supportsModelManager = $true
            note = "$routeSlug 连接器通道（由桌面配置自动发现）。"
        }
        $channelList.Add($newCh)
        $existingIds[$pluginName] = $true
        $discovered += $routeSlug
    }
    if ($discovered.Count -gt 0 -and -not $DryRun) {
        $regOut = [ordered]@{
            version  = $(if ($regDoc.version) { $regDoc.version } else { 1 })
            channels = @($channelList.ToArray())
        }
        [IO.File]::WriteAllText($regPath, ($regOut | ConvertTo-Json -Depth 8) + "`n", $utf8NoBom)
    }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $RoutesDir '.backups'
$report = @()
$skipped = @()

# Plugin ids already carried by the headless profile patch: those entries need no
# `- insert:` wrapper in a route file.
$headlessIds = @{}
if ($HeadlessPatch -and (Test-Path -LiteralPath $HeadlessPatch)) {
    $headlessText = [IO.File]::ReadAllText($HeadlessPatch, [Text.Encoding]::UTF8)
    if ($headlessText.Length -gt 0 -and $headlessText[0] -eq [char]0xFEFF) { $headlessText = $headlessText.Substring(1) }
    foreach ($hl in ($headlessText -split "`r?`n")) {
        if ($hl -match '^\s*- id:\s*([A-Za-z0-9_.-]+)\s*$') { $headlessIds[$Matches[1]] = $true }
    }
}

foreach ($ch in $channelList) {
    if ($ch.kind -ne 'connector' -or -not $ch.pluginId) { continue }
    $pluginId = [string]$ch.pluginId
    $pluginPkg = if ($ch.pluginPackage) { [string]$ch.pluginPackage } else { $pluginId }
    $routeName = [string]$ch.route

    $block = Get-EntryBlock -Lines $srcLines -Id $pluginId
    if (-not $block) {
        $skipped += [pscustomobject]@{ route = $routeName; reason = "Entry not found in desktop patch: $pluginId" }
        continue
    }

    $pkgDir = Join-Path $DesktopHome "profiles\desktop\node_modules\$pluginPkg"
    $entryRel = 'lib/index.js'
    $pkgJsonPath = Join-Path $pkgDir 'package.json'
    if (Test-Path -LiteralPath $pkgJsonPath) {
        try {
            $pkgObj = ([IO.File]::ReadAllText($pkgJsonPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json
            if ($pkgObj.main) { $entryRel = ([string]$pkgObj.main).TrimStart('./').TrimStart('.\') }
        } catch {}
    }
    $pluginIndex = (Join-Path $pkgDir $entryRel).Replace('\', '/')
    $fileUrl = 'file:///' + $pluginIndex
    $newBlock = New-Object System.Collections.Generic.List[string]
    $nameReplaced = $false
    foreach ($line in $block.Lines) {
        if (-not $nameReplaced -and $line -match '^\s+name:\s*') {
            $indent = ([regex]::Match($line, '^\s*')).Value
            $newBlock.Add("$indent" + "name: $fileUrl")
            $nameReplaced = $true
        } else {
            $newBlock.Add($line)
        }
    }
    if (-not $nameReplaced) {
        $skipped += [pscustomobject]@{ route = $routeName; reason = "No name: line found in block $pluginId" }
        continue
    }

    $routeFile = Join-Path $RoutesDir "$routeName.yml"
    $fileExisted = Test-Path -LiteralPath $routeFile
    $oldLines = @()
    if ($fileExisted) {
        $old = [IO.File]::ReadAllText($routeFile, [Text.Encoding]::UTF8)
        if ($old.Length -gt 0 -and $old[0] -eq [char]0xFEFF) { $old = $old.Substring(1) }
        $oldLines = @($old -split "`r?`n")
    }
    $layout = Get-RouteLayout -Lines $oldLines -Id $pluginId

    # Keep an existing `- insert:` wrapper. A bare top-level entry is only written when the
    # headless patch already carries this plugin; otherwise wrap it so the plugin resolves
    # its adapter instead of failing with NO_ADAPTER.
    $useInsert = $true
    if ($layout.Found -and $layout.WrappedInInsert) {
        $useInsert = $true
    } elseif ($headlessIds.ContainsKey($pluginId)) {
        $useInsert = $false
    }

    $tail = @($layout.Tail)
    if (-not $fileExisted -and $tail.Count -eq 0 -and $ch.provider) {
        $tail = @(New-DefaultTailBlock -Channel $ch)
    }

    $outLines = New-Object System.Collections.Generic.List[string]
    foreach ($l in @($layout.Head)) { $outLines.Add([string]$l) }
    if ($useInsert) {
        $outLines.Add([string]$layout.InsertLine)
        foreach ($l in @($layout.Siblings)) {
            $line = [string]$l
            if ($line.Trim() -eq '') { $outLines.Add('') } else { $outLines.Add('    ' + $line) }
        }
        foreach ($l in $newBlock) {
            if ($l.Trim() -eq '') { $outLines.Add('') } else { $outLines.Add('    ' + $l) }
        }
    } else {
        foreach ($l in $newBlock) { $outLines.Add($l) }
    }
    if ($tail.Count -gt 0) {
        $outLines.Add('')
        foreach ($l in $tail) { $outLines.Add([string]$l) }
    }
    $text = ($outLines -join "`n").TrimEnd() + "`n"

    if (-not $DryRun) {
        if (Test-Path -LiteralPath $routeFile) {
            New-Item -ItemType Directory -Force $backupDir | Out-Null
            Copy-Item -LiteralPath $routeFile -Destination (Join-Path $backupDir "$routeName.yml.$stamp.bak") -Force
            Get-ChildItem -LiteralPath $backupDir -Filter "$routeName.yml.*.bak" -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTimeUtc -Descending |
                Select-Object -Skip 10 |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
        [IO.File]::WriteAllText($routeFile, $text, $utf8NoBom)
    }
    $report += [pscustomobject]@{
        route = $routeName
        file = $routeFile
        wrappedInInsert = [bool]$useInsert
        bytes = $utf8NoBom.GetByteCount($text)
        lines = $outLines.Count
        tailKept = $tail.Count
        dryRun = [bool]$DryRun
    }
}

[pscustomobject]@{
    ok = $true
    desktopPatch = $DesktopPatch
    routesDir = $RoutesDir
    syncedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    discovered = $discovered
    routes = $report
    skipped = $skipped
} | ConvertTo-Json -Depth 5
