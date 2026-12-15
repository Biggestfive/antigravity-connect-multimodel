<#
.SYNOPSIS
  Install antigravity-connect-multimodel into the local Antigravity plugins directory.

.EXAMPLE
  .\scripts\install.ps1 -DshRoot "C:\path\to\deepseek-harness" -DesktopHome "C:\path\to\dsh-home"
#>
[CmdletBinding()]
param(
    [string]$TargetDir = $(Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-connect-multimodel'),
    [string]$DshRoot = $(if ($env:NEON_DSH_ROOT) { $env:NEON_DSH_ROOT } else { '' }),
    [string]$DesktopHome = $(if ($env:NEON_DSH_DESKTOP_HOME) { $env:NEON_DSH_DESKTOP_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
    [switch]$SkipSync
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$repoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "[1/4] Copying plugin files to $TargetDir ..."
New-Item -ItemType Directory -Force $TargetDir | Out-Null
foreach ($item in @('assets', 'resources', 'routes', 'scripts', 'skills', 'plugin.json', 'package.json', 'server.mjs', 'README.md', 'LICENSE')) {
    $src = Join-Path $repoRoot $item
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination $TargetDir -Recurse -Force
    }
}

Write-Host "[2/4] Writing mcp_config.json ..."
$mcpConfig = [ordered]@{
    mcpServers = [ordered]@{
        multimodel = [ordered]@{
            command = 'node'
            args    = @('${PLUGIN_ROOT}/server.mjs')
            env     = [ordered]@{
                NEON_DSH_WORKER       = '${PLUGIN_ROOT}/scripts/dsh-worker.ps1'
                NEON_DSH_SYNC_SCRIPT  = '${PLUGIN_ROOT}/scripts/sync-routes.ps1'
                NEON_DSH_ROUTES       = '${PLUGIN_ROOT}/routes'
                NEON_DSH_DATA_DIR     = '${PLUGIN_DATA}'
                NEON_DSH_DESKTOP_HOME = $DesktopHome
                NEON_DSH_ROOT         = $DshRoot
            }
        }
    }
}
[IO.File]::WriteAllText((Join-Path $TargetDir 'mcp_config.json'), ($mcpConfig | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)

Write-Host "[3/4] Installing standalone dependencies (yaml) ..."
Push-Location -LiteralPath $TargetDir
try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

if (-not $SkipSync -and (Test-Path -LiteralPath (Join-Path $DesktopHome 'profiles\desktop\cordis.patch.yml'))) {
    Write-Host "[4/4] Discovering and syncing connector routes from DSH desktop ..."
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $TargetDir 'scripts\sync-routes.ps1') -DesktopHome $DesktopHome -RoutesDir (Join-Path $TargetDir 'routes') -Discover
} else {
    Write-Host "[4/4] Skipped desktop route sync (pass -DesktopHome when ready)."
}

Write-Host "`nInstalled! Restart Antigravity or refresh MCP Servers to activate antigravity-connect-multimodel."
