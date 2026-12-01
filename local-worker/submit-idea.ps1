param(
    [Parameter(Mandatory = $true)]
    [string]$Idea,
    [string]$Repo = "",
    [string]$ConfigPath = "",
    [string]$Model = "",
    [string]$Effort = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$pipelineScript = Join-Path $PSScriptRoot "idea-pipeline.mjs"
$tmpDir = Join-Path $PSScriptRoot ".state\tmp"
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
$ideaFile = Join-Path $tmpDir ("submit-idea-" + [Guid]::NewGuid().ToString("N") + ".txt")
[System.IO.File]::WriteAllText($ideaFile, $Idea, [System.Text.UTF8Encoding]::new($false))

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    $nodeCmd = Get-Command node -ErrorAction Stop
}

$nodeArgs = New-Object 'System.Collections.Generic.List[string]'
[void]$nodeArgs.Add($pipelineScript)
[void]$nodeArgs.Add("--idea-file")
[void]$nodeArgs.Add($ideaFile)

if (-not [string]::IsNullOrWhiteSpace($Repo)) {
    [void]$nodeArgs.Add("--repo")
    [void]$nodeArgs.Add($Repo)
}
if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    [void]$nodeArgs.Add("--config")
    [void]$nodeArgs.Add($ConfigPath)
}
if (-not [string]::IsNullOrWhiteSpace($Model)) {
    [void]$nodeArgs.Add("--model")
    [void]$nodeArgs.Add($Model)
}
if (-not [string]::IsNullOrWhiteSpace($Effort)) {
    [void]$nodeArgs.Add("--effort")
    [void]$nodeArgs.Add($Effort)
}

try {
    & $nodeCmd.Source @nodeArgs
    exit $LASTEXITCODE
} finally {
    Remove-Item -LiteralPath $ideaFile -Force -ErrorAction SilentlyContinue
}
