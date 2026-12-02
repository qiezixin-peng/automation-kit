param(
    [string]$TaskName = "Antigravity-GitHub-Autopilot",
    [ValidateRange(1, 1440)]
    [int]$IntervalMinutes = 2,
    [ValidateRange(1, 20)]
    [int]$MaxItems = 2,
    [switch]$DryRun,
    [switch]$Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$runnerPath = (Resolve-Path (Join-Path $PSScriptRoot "run-autopilot.ps1")).Path
$kitRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# Native Win32 powershell.exe wrapped with conhost.exe --headless guarantees zero popup windows.
$shellExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$conhostExe = Join-Path $env:SystemRoot "System32\conhost.exe"

$argParts = @(
    "--headless",
    "`"$shellExe`"",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy", "Bypass",
    "-File", "`"$runnerPath`"",
    "-MaxItems", "$MaxItems"
)
$arguments = $argParts -join " "

if ($DryRun) {
    $preview = [ordered]@{
        task_name = $TaskName
        action = if ($Unregister) { "unregister" } else { "register" }
        interval_minutes = $IntervalMinutes
        max_items = $MaxItems
        executable = $conhostExe
        arguments = $arguments
        working_directory = $kitRoot
    } | ConvertTo-Json -Depth 3
    Write-Output $preview
    exit 0
}

if ($Unregister) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "已注销定时任务: $TaskName"
    } else {
        Write-Output "未找到定时任务: $TaskName"
    }
    exit 0
}

$action = New-ScheduledTaskAction -Execute $conhostExe -Argument $arguments -WorkingDirectory $kitRoot
$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At ((Get-Date).AddMinutes(1)) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "Headless GitHub Project #1 autonomous engineering autopilot" `
    -Force | Out-Null

Write-Output "已注册定时任务: $TaskName (每 $IntervalMinutes 分钟无窗口巡检一次, max_items=$MaxItems)"
