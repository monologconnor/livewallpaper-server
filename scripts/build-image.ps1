<#
.SYNOPSIS
    构建 LiveWallpaper Server 镜像（Windows PowerShell 版）。

.DESCRIPTION
    构建上下文：仓库根目录（脚本会自动切到该目录）。
    依赖：Docker（多架构需要 buildx + Docker Desktop）。

    用法：
        powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-image.ps1
        powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-image.ps1 -Multi -Push

.PARAMETER Multi
    构建多架构镜像（默认 linux/amd64,linux/arm64,linux/arm/v7），需要配合 -Push。

.PARAMETER Push
    推送到镜像仓库（需要先 docker login）。

.PARAMETER Image
    镜像名，默认 livewallpaper-server；推送示例：ghcr.io/<user>/livewallpaper-server。

.PARAMETER Version
    版本号，默认 1.0.0。

.PARAMETER Platforms
    多架构平台列表。
#>
param(
    [switch]$Multi,
    [switch]$Push,
    [string]$Image = 'livewallpaper-server',
    [string]$Version = '1.0.0',
    [string]$Platforms = 'linux/amd64,linux/arm64,linux/arm/v7'
)

$ErrorActionPreference = 'Stop'
$nasDir = Split-Path $PSScriptRoot -Parent
Set-Location $nasDir

if ($Multi) {
    if (-not $Push) {
        Write-Host '-Multi 需要配合 -Push：多架构镜像无法 --load 到本地 Docker' -ForegroundColor Red
        exit 2
    }
    Write-Host "docker buildx build --platform $Platforms -t ${Image}:${Version} -t ${Image}:latest --push ."
    docker buildx build --platform $Platforms -t "${Image}:${Version}" -t "${Image}:latest" --build-arg "VERSION=$Version" --push .
} else {
    Write-Host "docker build -t ${Image}:${Version} -t ${Image}:latest ."
    docker build -t "${Image}:${Version}" -t "${Image}:latest" --build-arg "VERSION=$Version" .
}

if ($LASTEXITCODE -ne 0) {
    Write-Host "镜像构建失败（exit $LASTEXITCODE）" -ForegroundColor Red
    exit $LASTEXITCODE
}
Write-Host "完成：${Image}:${Version} / ${Image}:latest" -ForegroundColor Green
