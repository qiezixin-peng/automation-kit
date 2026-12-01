param(
    [string]$TaskName = "Antigravity-GitHub-Issue-Worker",
    [ValidateRange(1, 1440)]
    [int]$IntervalMinutes = 10,
    [ValidateRange(1, 20)]
    [int]$MaxIssues = 2,
    [ValidateSet("all", "plan", "implement")]
    [string]$Mode = "all",
    [switch]$Continuous,
    [switch]$DryRun,
    [switch]$Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$runnerPath = (Resolve-Path (Join-Path $PSScriptRoot "run-worker.ps1")).Path
$kitRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

$pwshCmd = Get-Command pwsh.exe -ErrorAction SilentlyContinue
$shellExe = if ($pwshCmd) { $pwshCmd.Source } else { (Get-Command powershell.exe).Source }

$argParts = @(
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy", "Bypass",
    "-File", "`"$runnerPath`"",
    "-Mode", $Mode,
    "-MaxIssues", "$MaxIssues"
)
if ($Continuous -or $MaxIssues -gt 1) {
    $argParts += "-Continuous"
}
$arguments = $argParts -join " "

if ($DryRun) {
    $preview = [ordered]@{
        task_name = $TaskName
        action = if ($Unregister) { "unregister" } else { "register" }
        interval_minutes = $IntervalMinutes
        max_issues = $MaxIssues
        mode = $Mode
        continuous = [bool]($Continuous -or $MaxIssues -gt 1)
        executable = $shellExe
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

$action = New-ScheduledTaskAction -Execute $shellExe -Argument $arguments -WorkingDirectory $kitRoot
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
    -Description "Zero-idle local GitHub Issue worker powered by official Antigravity CLI (agy)" `
    -Force | Out-Null

Write-Output "已注册定时任务: $TaskName (每 $IntervalMinutes 分钟检查一次, max_issues=$MaxIssues, mode=$Mode)"
