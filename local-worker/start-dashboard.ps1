param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 4789,
    [string]$ConfigPath = "",
    [switch]$Background,
    [switch]$OpenBrowser,
    [switch]$Status,
    [switch]$Stop
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$serverScript = Join-Path $PSScriptRoot "dashboard-server.mjs"
$stateDir = Join-Path $PSScriptRoot ".state"
$logsDir = Join-Path $stateDir "logs"
$pidFile = Join-Path $stateDir "dashboard.pid"
$healthUrl = "http://127.0.0.1:$Port/api/health"
$dashboardUrl = "http://127.0.0.1:$Port"

function Get-Health {
    try {
        return Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
    } catch {
        return $null
    }
}

if ($Status) {
    $health = Get-Health
    $storedPid = if (Test-Path -LiteralPath $pidFile) { (Get-Content -LiteralPath $pidFile -Raw).Trim() } else { $null }
    [ordered]@{
        running = [bool]($health -and $health.ok)
        url = $dashboardUrl
        pid = if ($health -and $health.pid) { $health.pid } else { $storedPid }
        startedAt = if ($health) { $health.startedAt } else { $null }
    } | ConvertTo-Json -Depth 3
    exit 0
}

if ($Stop) {
    $health = Get-Health
    $targetPid = $null
    if ($health -and $health.pid) {
        $targetPid = [int]$health.pid
    } elseif (Test-Path -LiteralPath $pidFile) {
        $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim()
        if ($raw -match '^\d+$') { $targetPid = [int]$raw }
    }
    if ($targetPid) {
        $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -match '^node') {
            Stop-Process -Id $targetPid -Force
            Write-Output "已停止本地看板进程 (PID=$targetPid)"
        } else {
            Write-Output "未发现匹配的 Node 看板进程 (PID=$targetPid)"
        }
    } else {
        Write-Output "本地看板当前未运行。"
    }
    if (Test-Path -LiteralPath $pidFile) {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    }
    exit 0
}

$existing = Get-Health
if ($existing -and $existing.ok) {
    Write-Output "本地看板已在运行: $dashboardUrl (PID=$($existing.pid))"
    if ($OpenBrowser) {
        Start-Process $dashboardUrl
    }
    exit 0
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    $nodeCmd = Get-Command node -ErrorAction Stop
}

$argList = New-Object 'System.Collections.Generic.List[string]'
[void]$argList.Add($serverScript)
[void]$argList.Add("--port")
[void]$argList.Add([string]$Port)
if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
    [void]$argList.Add("--config")
    [void]$argList.Add($ConfigPath)
}

if ($Background) {
    New-Item -ItemType Directory -Path $logsDir -Force | Out-Null
    $stdoutLog = Join-Path $logsDir "dashboard-stdout.log"
    $stderrLog = Join-Path $logsDir "dashboard-stderr.log"

    $proc = Start-Process `
        -FilePath $nodeCmd.Source `
        -ArgumentList $argList.ToArray() `
        -WorkingDirectory $PSScriptRoot `
        -WindowStyle Hidden `
        -PassThru `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog

    [System.IO.File]::WriteAllText($pidFile, [string]$proc.Id, [System.Text.UTF8Encoding]::new($false))

    $ready = $null
    for ($i = 0; $i -lt 20; $i += 1) {
        Start-Sleep -Milliseconds 250
        $ready = Get-Health
        if ($ready -and $ready.ok) { break }
    }
    if (-not $ready -or -not $ready.ok) {
        $errTxt = if (Test-Path -LiteralPath $stderrLog) { Get-Content -LiteralPath $stderrLog -Raw } else { "" }
        throw "启动本地看板超时: $errTxt"
    }

    Write-Output "本地看板已后台启动: $dashboardUrl (PID=$($ready.pid))"
    if ($OpenBrowser) {
        Start-Process $dashboardUrl
    }
    exit 0
}

if ($OpenBrowser) {
    Start-Process $dashboardUrl
}
& $nodeCmd.Source @argList
exit $LASTEXITCODE
