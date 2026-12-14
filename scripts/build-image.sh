#!/usr/bin/env bash
# 构建 LiveWallpaper Server 镜像（构建上下文：仓库根目录）。
# 依赖：Docker（多架构需要 buildx）。
#
# 用法：
#   ./scripts/build-image.sh                  # 构建当前平台镜像并加载到本地
#   ./scripts/build-image.sh --multi --push   # 多架构构建并推送到镜像仓库
# 环境变量：
#   IMAGE      镜像名（默认 livewallpaper-server；推送示例：ghcr.io/<user>/livewallpaper-server）
#   VERSION    版本号（默认 1.0.0）
#   PLATFORMS  多架构平台列表（默认 linux/amd64,linux/arm64,linux/arm/v7）
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${IMAGE:-livewallpaper-server}"
VERSION="${VERSION:-1.0.0}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64,linux/arm/v7}"
MULTI=0
PUSH=0
for arg in "$@"; do
  case "$arg" in
    --multi) MULTI=1 ;;
    --push) PUSH=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

if [ "$MULTI" = 1 ]; then
  if [ "$PUSH" != 1 ]; then
    echo "--multi 需要配合 --push：多架构镜像无法 --load 到本地 Docker" >&2
    exit 2
  fi
  echo "docker buildx build --platform ${PLATFORMS} -t ${IMAGE}:${VERSION} -t ${IMAGE}:latest --push ."
  docker buildx build \
    --platform "$PLATFORMS" \
    -t "${IMAGE}:${VERSION}" \
    -t "${IMAGE}:latest" \
    --build-arg "VERSION=${VERSION}" \
    --push .
else
  echo "docker build -t ${IMAGE}:${VERSION} -t ${IMAGE}:latest ."
  docker build \
    -t "${IMAGE}:${VERSION}" \
    -t "${IMAGE}:latest" \
    --build-arg "VERSION=${VERSION}" \
    .
fi
