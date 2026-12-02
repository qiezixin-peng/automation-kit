param(
    [string]$ConfigPath = "",
    [ValidateRange(1, 20)]
    [int]$MaxItems = 2,
    [switch]$DryRun,
    [switch]$SkipSync
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$scriptPath = Join-Path $PSScriptRoot "project-autopilot.mjs"
if (-not (Test-Path -LiteralPath $scriptPath)) {
    throw "未找到 Project Autopilot 主脚本: $scriptPath"
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    $nodeCmd = Get-Command node -ErrorAction Stop
}

$nodeArgs = New-Object 'System.Collections.Generic.List[string]'
[void]$nodeArgs.Add($scriptPath)
[void]$nodeArgs.Add("--once")
[void]$nodeArgs.Add("--max-items")
[void]$nodeArgs.Add([string]$MaxItems)

if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    [void]$nodeArgs.Add("--config")
    [void]$nodeArgs.Add($ConfigPath)
}
if ($DryRun) {
    [void]$nodeArgs.Add("--dry-run")
}
if ($SkipSync) {
    [void]$nodeArgs.Add("--skip-sync")
}

& $nodeCmd.Source @nodeArgs
exit $LASTEXITCODE
