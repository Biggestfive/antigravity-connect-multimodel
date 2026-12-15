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

$source = [IO.File]::ReadAllText($DesktopPatch, [Text.Encoding]::UTF8)
if ($source.Length -gt 0 -and $source[0] -eq [char]0xFEFF) { $source = $source.Substring(1) }
$srcLines = $source -split "`r?`n"

function Get-EntryBlock {
    param([string[]]$Lines, [string]$Id)
    $start = -1
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match "^- id:\s*$([regex]::Escape($Id))\s*$") { $start = $i; break }
    }
    if ($start -lt 0) { return $null }
    $end = $Lines.Count
    for ($i = $start + 1; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match '^- ') { $end = $i; break }
    }
    $last = $end - 1
    while ($last -gt $start -and ($Lines[$last].Trim() -eq '' -or $Lines[$last].TrimStart().StartsWith('#'))) { $last-- }
    return [pscustomobject]@{ Start = $start; End = $end; Lines = @($Lines[$start..$last]) }
}

function Get-RouteTail {
    param([string[]]$Lines, [string]$Id)
    $start = -1
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match "^- id:\s*$([regex]::Escape($Id))\s*$") { $start = $i; break }
    }
    if ($start -lt 0) { return @() }
    $next = $Lines.Count
    for ($i = $start + 1; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match '^- ') { $next = $i; break }
    }
    if ($next -ge $Lines.Count) { return @() }
    $tailStart = $next
    while ($tailStart -gt 0 -and $Lines[$tailStart - 1].TrimStart().StartsWith('#')) { $tailStart-- }
    return @($Lines[$tailStart..($Lines.Count - 1)])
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
        if ($line -match '^- id:\s*(dsh-connect-[a-zA-Z0-9_-]+)\s*$') {
            $pidName = $Matches[1]
            if (-not $existingIds.ContainsKey($pidName)) {
                $routeSlug = ($pidName -replace '^dsh-connect-', '').ToLowerInvariant()
                $pkgPath = Join-Path $DesktopHome "profiles\desktop\node_modules\$pidName\lib\index.js"
                if (Test-Path -LiteralPath $pkgPath) {
                    $newCh = [pscustomobject]@{
                        route = $routeSlug
                        displayName = $routeSlug
                        provider = $routeSlug
                        kind = 'connector'
                        pluginId = $pidName
                        pluginPackage = $pidName
                        priority = 30 + $discovered.Count
                        autoEligible = $true
                        supportsContextOverride = $true
                        supportsModelManager = $true
                        note = "$routeSlug 连接器通道（由桌面配置自动发现）。"
                    }
                    $channelList.Add($newCh)
                    $existingIds[$pidName] = $true
                    $discovered += $routeSlug
                }
            }
        }
    }
    if ($discovered.Count -gt 0 -and -not $DryRun) {
        $regDoc.channels = @($channelList)
        [IO.File]::WriteAllText($regPath, ($regDoc | ConvertTo-Json -Depth 8) + "`n", $utf8NoBom)
    }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $RoutesDir '.backups'
$report = @()
$skipped = @()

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
    $oldLines = @()
    if (Test-Path -LiteralPath $routeFile) {
        $old = [IO.File]::ReadAllText($routeFile, [Text.Encoding]::UTF8)
        if ($old.Length -gt 0 -and $old[0] -eq [char]0xFEFF) { $old = $old.Substring(1) }
        $oldLines = @($old -split "`r?`n")
    }
    $head = @()
    for ($hi = 0; $hi -lt $oldLines.Count; $hi++) {
        if ($oldLines[$hi] -match "^- id:\s*$([regex]::Escape($pluginId))\s*$") {
            if ($hi -gt 0) { $head = @($oldLines[0..($hi - 1)]) }
            break
        }
    }
    $tail = @(Get-RouteTail -Lines $oldLines -Id $pluginId)

    $outLines = New-Object System.Collections.Generic.List[string]
    foreach ($l in $head) { $outLines.Add($l) }
    foreach ($l in $newBlock) { $outLines.Add($l) }
    if ($tail.Count -gt 0) {
        $outLines.Add('')
        foreach ($l in $tail) { $outLines.Add($l) }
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
