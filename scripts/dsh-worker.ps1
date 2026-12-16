<#
.SYNOPSIS
  Neon -> DeepSeek Harness worker bridge (config-driven via routes/channels.json).
  Dispatches one coding task to `dsh headless --json` and returns a compact JSON report.
#>
[CmdletBinding()]
param(
    [string]$Task,
    [string]$TaskFile,
    [Parameter(Mandatory = $true)][string]$WorkDir,
    [string]$SessionId,
    [string]$Route = 'auto',
    [string]$DesktopHome = $(if ($env:NEON_DSH_DESKTOP_HOME) { $env:NEON_DSH_DESKTOP_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
    [string]$Model,
    [string]$ThinkingEffort,
    [string]$OverlayFile,
    [string]$StatusFile,
    [string]$DshRoot = $(if ($env:NEON_DSH_ROOT) { $env:NEON_DSH_ROOT } else { Join-Path $env:USERPROFILE 'deepseek-harness' }),
    [string]$RoutesDir = $(if ($env:NEON_DSH_ROUTES) { $env:NEON_DSH_ROUTES } else { '' }),
    [string]$LogDir = $(if ($env:NEON_DSH_DATA_DIR) { Join-Path $env:NEON_DSH_DATA_DIR 'logs' } else { '' }),
    [switch]$NoContract,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
$utf8Bom = New-Object System.Text.UTF8Encoding $true
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $RoutesDir) { $RoutesDir = Join-Path $baseDir 'routes' }
if (-not $LogDir) { $LogDir = Join-Path $baseDir 'logs' }
New-Item -ItemType Directory -Force $LogDir | Out-Null

function Fail([string]$msg) {
    [pscustomobject]@{ ok = $false; error = $msg } | ConvertTo-Json -Compress
    exit 2
}

function Load-Channels([string]$dir) {
    $regPath = Join-Path $dir 'channels.json'
    if (Test-Path -LiteralPath $regPath) {
        $raw = [IO.File]::ReadAllText($regPath, [Text.Encoding]::UTF8)
        $doc = $raw | ConvertFrom-Json
        if ($doc -and $doc.channels) { return @($doc.channels) }
    }
    return @(
        [pscustomobject]@{ route = 'workbuddy'; provider = 'workbuddy'; kind = 'connector'; credentialFile = '.workbuddy-pool.cn.json'; priority = 10; autoEligible = $true },
        [pscustomobject]@{ route = 'trae'; provider = 'trae'; kind = 'connector'; credentialFile = '.trae-auth.cn.json'; priority = 20; autoEligible = $true },
        [pscustomobject]@{ route = 'apikey'; provider = 'deepseek-official'; kind = 'official'; priority = 90; autoEligible = $false },
        [pscustomobject]@{ route = 'account'; provider = 'deepseek-account'; kind = 'official'; priority = 95; autoEligible = $false }
    )
}

function Get-GitStatusMap([string]$root) {
    $map = @{}
    $lines = @(git status --porcelain 2>$null)
    foreach ($line in $lines) {
        if (-not $line -or $line.Length -lt 4) { continue }
        $rel = $line.Substring(3).Trim()
        if ($rel -match ' -> (.+)$') { $rel = $Matches[1].Trim() }
        $rel = $rel.Trim('"')
        $full = Join-Path $root $rel
        $sig = $line
        if (Test-Path -LiteralPath $full -PathType Leaf) {
            try {
                $fi = Get-Item -LiteralPath $full
                $sig = "$line|$($fi.Length)|$($fi.LastWriteTimeUtc.Ticks)"
            } catch {}
        }
        $map[$line] = $sig
    }
    return $map
}

function Prune-OldLogs([string]$dir, [int]$keep = 100) {
    try {
        $files = Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '*.jsonl' -or $_.Name -like '*.stderr.txt' } |
            Sort-Object LastWriteTimeUtc -Descending
        if ($files.Count -gt ($keep * 2)) {
            $files | Select-Object -Skip ($keep * 2) | Remove-Item -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

function Write-WorkerStatus([string]$StatusPath, $Progress) {
    if (-not $StatusPath) { return }
    try {
        $payload = [pscustomobject]@{
            sessionId = $Progress.sessionId
            toolCalls = [int]$Progress.toolCalls
            lastEvent = [string]$Progress.lastEvent
            updatedAt = (Get-Date).ToUniversalTime().ToString('o')
        }
        $json = $payload | ConvertTo-Json -Compress
        # Keep the BOM: the server (Node) and the DSH panels both read this as UTF-8-with-BOM.
        [IO.File]::WriteAllText($StatusPath, $json, $utf8Bom)
    } catch {}
}

function Update-WorkerProgress($Progress, $Event) {
    switch ([string]$Event.type) {
        'session' {
            if ($Event.sessionId) { $Progress.sessionId = [string]$Event.sessionId }
            $Progress.lastEvent = '会话已建立'
        }
        'tool_call' {
            $Progress.toolCalls = [int]$Progress.toolCalls + 1
            $toolName = ''
            if ($Event.name) { $toolName = [string]$Event.name }
            elseif ($Event.tool) { $toolName = [string]$Event.tool }
            if ($toolName) { $Progress.lastEvent = "调用工具：$toolName" }
            else { $Progress.lastEvent = "调用工具 #$($Progress.toolCalls)" }
        }
        'status' {
            if ($Event.phase) { $Progress.lastEvent = "状态：$([string]$Event.phase)" }
        }
        'error' {
            $msg = if ($Event.message) { [string]$Event.message } else { '未知错误' }
            $Progress.lastEvent = "错误：$msg"
        }
        'final' {
            $Progress.lastEvent = '已产出最终结果'
        }
        default { }
    }
}

# ---------- inputs ----------
if (-not (Test-Path -LiteralPath $WorkDir -PathType Container)) { Fail "WorkDir not found: $WorkDir" }
$WorkDir = (Resolve-Path -LiteralPath $WorkDir).Path
if ($TaskFile) {
    if (-not (Test-Path -LiteralPath $TaskFile)) { Fail "TaskFile not found: $TaskFile" }
    $Task = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $TaskFile).Path, [Text.Encoding]::UTF8)
}
if ([string]::IsNullOrWhiteSpace($Task)) { Fail 'Provide -Task or -TaskFile.' }

$bin = Join-Path $DshRoot 'apps\cli\lib\bin.js'
if (-not (Test-Path -LiteralPath $bin)) { Fail "dsh CLI not found: $bin (run pnpm install && pnpm run build in $DshRoot)" }

# ---------- config-driven route selection ----------
$channels = @(Load-Channels $RoutesDir | Sort-Object { if ($null -ne $_.priority) { [int]$_.priority } else { 50 } })
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
function Test-KeyFile([string]$path) {
    (Test-Path -LiteralPath $path) -and
    [bool](Select-String -LiteralPath $path -Pattern '^\s*DEEPSEEK_API_KEY\s*=\s*\S+' -Quiet)
}
if ($null -ne $env:DEEPSEEK_API_KEY -and $env:DEEPSEEK_API_KEY.Trim() -eq '') {
    Remove-Item Env:\DEEPSEEK_API_KEY
}
$hasKey = [bool]$env:DEEPSEEK_API_KEY -or (Test-KeyFile (Join-Path $dshHome '.env')) -or (Test-KeyFile (Join-Path $WorkDir '.env'))
$connectorHome = if (Test-Path -LiteralPath (Join-Path $DesktopHome 'profiles\desktop')) { $DesktopHome } else { $null }

function Test-ChannelReady($ch) {
    $routeFile = Join-Path $RoutesDir "$($ch.route).yml"
    if (-not (Test-Path -LiteralPath $routeFile)) { return $false }
    if ($ch.kind -eq 'connector') {
        if (-not $connectorHome) { return $false }
        if ($ch.credentialFile) {
            return (Test-Path -LiteralPath (Join-Path $connectorHome $ch.credentialFile))
        }
        return $true
    }
    if ($ch.route -eq 'apikey') { return $hasKey }
    return $true
}

$Route = $Route.Trim().ToLowerInvariant()
$selectedChannel = $null
if ($Route -eq 'auto') {
    # Prefer autoEligible non-official channels in priority order
    foreach ($ch in $channels) {
        if ($ch.autoEligible -and (Test-ChannelReady $ch)) {
            $selectedChannel = $ch
            $Route = $ch.route
            break
        }
    }
    # Fallback to remaining channels only if no preferred channel is ready
    if (-not $selectedChannel) {
        foreach ($ch in $channels) {
            if (Test-ChannelReady $ch) {
                $selectedChannel = $ch
                $Route = $ch.route
                break
            }
        }
    }
    if (-not $selectedChannel) { Fail "No ready route found in $RoutesDir" }
} else {
    $selectedChannel = $channels | Where-Object { $_.route -eq $Route } | Select-Object -First 1
    if (-not $selectedChannel) {
        $fallbackYml = Join-Path $RoutesDir "$Route.yml"
        if (-not (Test-Path -LiteralPath $fallbackYml)) {
            $known = ($channels | ForEach-Object { $_.route }) -join ', '
            Fail "Unknown route '$Route' (registered: $known)"
        }
        $selectedChannel = [pscustomobject]@{ route = $Route; provider = $Route; kind = 'custom' }
    }
}

if ($selectedChannel.kind -eq 'connector') {
    if (-not $connectorHome) { Fail "Desktop home not found: $DesktopHome" }
    $env:DSH_HOME = $connectorHome
}

$overlay = Join-Path $RoutesDir "$Route.yml"
if ($OverlayFile) {
    if (-not (Test-Path -LiteralPath $OverlayFile)) { Fail "OverlayFile not found: $OverlayFile" }
    $overlay = $OverlayFile
} elseif (-not (Test-Path -LiteralPath $overlay)) {
    Fail "Route overlay not found: $overlay"
}
$patches = @($overlay)
$provider = if ($selectedChannel.provider) { [string]$selectedChannel.provider } else { $Route }

$modelOverlay = $null
if ($Model) {
    $modelOverlay = Join-Path $env:TEMP ("dsh-worker-model-$PID-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.yml')
    $providerYaml = "'" + $provider.Replace("'", "''") + "'"
    $modelYamlValue = "'" + $Model.Replace("'", "''") + "'"
    $modelYaml = "- id: agent-default-model`n  config:`n    provider: $providerYaml`n    model: $modelYamlValue`n"
    if ($ThinkingEffort) {
        $effortYaml = "'" + $ThinkingEffort.Replace("'", "''") + "'"
        $modelYaml += "    reasoningEffort: $effortYaml`n"
    }
    [IO.File]::WriteAllText($modelOverlay, $modelYaml, $utf8)
    $patches += $modelOverlay
} elseif ($ThinkingEffort) {
    Fail 'ThinkingEffort requires -Model (the model overlay rebuilds the whole agent-default-model config).'
}

# ---------- worker contract ----------
$contract = @"
[执行者契约 / Worker contract]
你是执行者，只负责按下面的任务单编码和修改文件。规则：
1. 只修改任务单"可修改"列出的文件或目录；其他文件只读。
2. 不要 git commit / push / reset / checkout，不要删除任务范围外的文件，不要安装全局软件。
3. 可以运行任务单允许的测试或构建命令来自检。
4. 完成后用中文简要汇报：改了哪些文件、各做了什么、自检结果、仍存在的问题。
5. 若修改或新建 Windows PowerShell 脚本（.ps1，尤其包含中文等非 ASCII 字符），必须使用 UTF-8 with BOM 编码保存，避免 Windows PowerShell 5.1 按 GBK 误解析报语法错。
6. 优先使用并行工具调用批量读取文件与独立检索，减少串行往返轮次。
----------------------------------------
"@
$fullTask = if ($NoContract -or $SessionId) { $Task } else { "$contract`n$Task" }

$dshArgs = @($bin, '--profile', 'headless')
foreach ($p in $patches) { $dshArgs += @('--patch', $p) }
$dshArgs += '--json'
if ($SessionId) { $dshArgs += @('--session-id', $SessionId) }
$dshArgs += '-'

if ($DryRun) {
    try {
        [pscustomobject]@{
            ok = $true; dryRun = $true; route = $Route; provider = $provider; kind = $selectedChannel.kind
            model = $Model; thinkingEffort = $ThinkingEffort
            hasApiKey = $hasKey; dshHome = $env:DSH_HOME; routesDir = $RoutesDir; logDir = $LogDir
            workDir = $WorkDir; command = "node " + ($dshArgs -join ' ')
            taskPreview = $fullTask.Substring(0, [Math]::Min(300, $fullTask.Length))
        } | ConvertTo-Json -Depth 4 -Compress
    } finally {
        if ($modelOverlay -and (Test-Path -LiteralPath $modelOverlay)) { Remove-Item -LiteralPath $modelOverlay -Force -ErrorAction SilentlyContinue }
    }
    exit 0
}

# ---------- git baseline & run ----------
$sw = [Diagnostics.Stopwatch]::StartNew()
Push-Location -LiteralPath $WorkDir
try {
    $isGit = $false
    $eapGit = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    git rev-parse --is-inside-work-tree 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $isGit = $true }
    $beforeMap = if ($isGit) { Get-GitStatusMap $WorkDir } else { @{} }
    $ErrorActionPreference = $eapGit

    $stamp = "$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')-$PID"
    $eventsFile = Join-Path $LogDir "$stamp.jsonl"
    $errFile = Join-Path $LogDir "$stamp.stderr.txt"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $lines = New-Object System.Collections.Generic.List[string]
    $progress = @{ sessionId = $null; toolCalls = 0; lastEvent = '启动 dsh worker...' }
    if ($StatusFile) {
        $statusParent = Split-Path -Parent $StatusFile
        if ($statusParent -and -not (Test-Path -LiteralPath $statusParent)) {
            New-Item -ItemType Directory -Force $statusParent | Out-Null
        }
        Write-WorkerStatus -StatusPath $StatusFile -Progress $progress
    }
    try {
        $fullTask | & node @dshArgs 2> $errFile | ForEach-Object {
            $lineText = [string]$_
            $lines.Add($lineText)
            if ($StatusFile -and $lineText.Length -gt 0 -and $lineText[0] -eq '{') {
                $event = $null
                try { $event = $lineText | ConvertFrom-Json } catch { $event = $null }
                if ($null -ne $event) {
                    Update-WorkerProgress -Progress $progress -Event $event
                    Write-WorkerStatus -StatusPath $StatusFile -Progress $progress
                }
            }
        }
        $exit = $LASTEXITCODE
        if ($null -eq $exit) { $exit = 0 }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($StatusFile) {
        try {
            if (-not $progress.lastEvent) { $progress.lastEvent = 'worker 已退出' }
            Write-WorkerStatus -StatusPath $StatusFile -Progress $progress
        } catch {}
    }

    # Persist the raw event stream BEFORE parsing/post-processing: the .jsonl log is the only
    # complete record of the run, so a later failure (git / JSON / BOM check) must not lose it.
    try { [IO.File]::WriteAllLines($eventsFile, [string[]]@($lines), $utf8) } catch {}

    # ---------- parse & post-process ----------
    # Every step below is best effort. A throw here used to abort the script with no JSON on stdout,
    # which made server.mjs report "worker produced no JSON output" and drop changed/sessionId/toolCalls.
    $sid = $null; $final = $null; $turnEnd = $null; $toolCalls = 0; $errors = @()
    $changed = @(); $diffStat = $null; $warnings = @(); $stderrTail = ''
    try {
        Prune-OldLogs -dir $LogDir -keep 100

        foreach ($l in $lines) {
            if (-not $l -or $l[0] -ne '{') { continue }
            try { $e = $l | ConvertFrom-Json } catch { continue }
            switch ($e.type) {
                'session' { $sid = $e.sessionId }
                'final' { $final = $e.text }
                'tool_call' { $toolCalls++ }
                'error' { $errors += $e.message }
                'status' { if ($e.phase -eq 'turn_end') { $turnEnd = $e.reason } }
            }
        }

        if ($isGit) {
            $eapAfter = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $afterMap = Get-GitStatusMap $WorkDir
                foreach ($k in $afterMap.Keys) {
                    if (-not $beforeMap.ContainsKey($k) -or $beforeMap[$k] -ne $afterMap[$k]) {
                        $changed += $k
                    }
                }
                $diffStat = (git diff --stat 2>$null) -join "`n"
            } finally {
                $ErrorActionPreference = $eapAfter
            }
        }

        # PowerShell 5.1 reads BOM-less .ps1 as GBK: flag changed scripts that carry non-ASCII
        # bytes but no UTF-8 BOM (they would fail to parse with a syntax error).
        foreach ($entry in @($changed)) {
            $entryLine = [string]$entry
            if ($entryLine.Length -lt 4) { continue }
            $rel = $entryLine.Substring(3).Trim()
            if ($rel -match ' -> (.+)$') { $rel = $Matches[1].Trim() }
            $rel = $rel.Trim('"')
            if (-not $rel -or $rel -notmatch '\.ps1$') { continue }
            $target = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path $WorkDir $rel }
            if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { continue }
            try {
                $bytes = [IO.File]::ReadAllBytes($target)
                $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
                if ($hasBom) { continue }
                $hasNonAscii = $false
                foreach ($b in $bytes) { if ($b -ge 0x80) { $hasNonAscii = $true; break } }
                if ($hasNonAscii) {
                    $warnings += "检测到 .ps1 文件含非 ASCII 字符但缺少 UTF-8 BOM（PowerShell 5.1 可能解析报错）: $rel"
                }
            } catch {}
        }

        $stderrTail = if (Test-Path -LiteralPath $errFile) { ((Get-Content -LiteralPath $errFile -Encoding UTF8 -Tail 15) -join "`n") } else { '' }
    } catch {
        $warnings += "后处理失败（已降级为部分结果）: $($_.Exception.Message)"
    }
    $sw.Stop()

    [pscustomobject]@{
        ok             = ($exit -eq 0)
        exitCode       = $exit
        durationMs     = [int]$sw.ElapsedMilliseconds
        route          = $Route
        provider       = $provider
        model          = $Model
        thinkingEffort = $ThinkingEffort
        sessionId      = $sid
        turnEnd        = $turnEnd
        toolCalls      = $toolCalls
        final          = $final
        errors         = $errors
        changed        = $changed
        diffStat       = $diffStat
        warnings       = $warnings
        eventsLog      = $eventsFile
        stderrTail     = $(if ($exit -ne 0) { $stderrTail } else { $null })
    } | ConvertTo-Json -Depth 4 -Compress
}
catch {
    # Outermost safety net: the worker must ALWAYS emit one compact single-line JSON report.
    # Without it a late failure leaves stdout empty and the caller cannot tell a finished run
    # (with changed files / sessionId / toolCalls) from a crashed one.
    [pscustomobject]@{
        ok        = $false
        exitCode  = 1
        route     = $Route
        model     = $Model
        sessionId = $sid
        toolCalls = [int]$toolCalls
        error     = $_.Exception.Message
    } | ConvertTo-Json -Compress
    exit 1
}
finally {
    Pop-Location
    if ($modelOverlay -and (Test-Path -LiteralPath $modelOverlay)) { Remove-Item -LiteralPath $modelOverlay -Force -ErrorAction SilentlyContinue }
}
