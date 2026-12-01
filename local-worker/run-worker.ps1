param(
    [string]$ConfigPath = "",
    [string]$Repo = "",
    [ValidateSet("all", "plan", "implement")]
    [string]$Mode = "all",
    [switch]$Continuous,
    [ValidateRange(0, 100)]
    [int]$MaxIssues = 0,
    [switch]$DryRun,
    [string]$Model = "",
    [string]$Effort = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$workerScript = Join-Path $PSScriptRoot "antigravity-worker.mjs"
if (-not (Test-Path -LiteralPath $workerScript)) {
    throw "未找到 Worker 主脚本: $workerScript"
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    $nodeCmd = Get-Command node -ErrorAction Stop
}

$nodeArgs = New-Object 'System.Collections.Generic.List[string]'
[void]$nodeArgs.Add($workerScript)

if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    [void]$nodeArgs.Add("--config")
    [void]$nodeArgs.Add($ConfigPath)
}
if (-not [string]::IsNullOrWhiteSpace($Repo)) {
    [void]$nodeArgs.Add("--repo")
    [void]$nodeArgs.Add($Repo)
}
if (-not [string]::IsNullOrWhiteSpace($Mode)) {
    [void]$nodeArgs.Add("--mode")
    [void]$nodeArgs.Add($Mode)
}
if ($Continuous) {
    [void]$nodeArgs.Add("--continuous")
}
if ($MaxIssues -gt 0) {
    [void]$nodeArgs.Add("--max-issues")
    [void]$nodeArgs.Add([string]$MaxIssues)
}
if ($DryRun) {
    [void]$nodeArgs.Add("--dry-run")
}
if (-not [string]::IsNullOrWhiteSpace($Model)) {
    [void]$nodeArgs.Add("--model")
    [void]$nodeArgs.Add($Model)
}
if (-not [string]::IsNullOrWhiteSpace($Effort)) {
    [void]$nodeArgs.Add("--effort")
    [void]$nodeArgs.Add($Effort)
}

& $nodeCmd.Source @nodeArgs
exit $LASTEXITCODE
