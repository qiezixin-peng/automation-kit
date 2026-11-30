[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Repo,

    [string]$ExtraLabelsJson = "",

    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function ConvertFrom-JsonArray {
    param([Parameter(Mandatory = $true)][string]$JsonText)
    $parsed = $JsonText | ConvertFrom-Json
    $result = New-Object 'System.Collections.Generic.List[object]'
    if ($null -eq $parsed) {
        return $result
    }
    if ($parsed -is [System.Array]) {
        foreach ($entry in $parsed) {
            if ($null -ne $entry) {
                $result.Add($entry)
            }
        }
    }
    else {
        $result.Add($parsed)
    }
    return $result
}

$KitRoot = Split-Path -Parent $PSScriptRoot
$DefaultLabelsPath = Join-Path $KitRoot "labels.json"

if (-not (Test-Path -LiteralPath $DefaultLabelsPath)) {
    throw "未找到标准标签文件: $DefaultLabelsPath"
}

$labels = ConvertFrom-JsonArray -JsonText (Get-Content -LiteralPath $DefaultLabelsPath -Raw -Encoding UTF8)

if (-not [string]::IsNullOrWhiteSpace($ExtraLabelsJson)) {
    if (Test-Path -LiteralPath $ExtraLabelsJson) {
        $extraRaw = Get-Content -LiteralPath $ExtraLabelsJson -Raw -Encoding UTF8
    }
    else {
        $extraRaw = $ExtraLabelsJson
    }
    foreach ($entry in (ConvertFrom-JsonArray -JsonText $extraRaw)) {
        $labels.Add($entry)
    }
}

Write-Host "准备向仓库 [$Repo] 同步 $($labels.Count) 个标签..."

foreach ($item in $labels) {
    $name = [string]$item.name
    $color = ([string]$item.color).TrimStart('#')
    $desc = [string]$item.description

    if ([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($color)) {
        throw "标签定义缺少 name 或 color: $($item | ConvertTo-Json -Compress)"
    }

    if ($DryRun) {
        Write-Host "[DryRun] gh label create `"$name`" --repo `"$Repo`" --color `"$color`" --description `"$desc`" --force"
        continue
    }

    & gh label create $name --repo $Repo --color $color --description $desc --force
    if ($LASTEXITCODE -ne 0) {
        throw "同步标签 [$name] 到 [$Repo] 失败，退出码: $LASTEXITCODE"
    }
}

Write-Host "标签同步完成: $Repo"
