# syntax=docker/dockerfile:1
# LiveWallpaper Server 镜像（通用版，不限定平台）
# - 零 npm 依赖：镜像里没有 node_modules，也不执行 npm install
# - 系统 ffmpeg 负责视频封面截帧；tzdata 让 TZ 环境变量生效
# - 壁纸库与数据全部通过卷挂载（镜像里不含任何用户数据）
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine

ARG VERSION=1.0.0
LABEL org.opencontainers.image.title="LiveWallpaper Server" \
      org.opencontainers.image.description="Wallpaper index / playlist server with web UI (HTTP media streaming)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://github.com/monologconnor/livewallpaper-server" \
      org.opencontainers.image.licenses="GPL-3.0"

ENV NODE_ENV=production \
    PORT=8686 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    TZ=UTC

WORKDIR /app

# ffmpeg：视频封面截帧（失败时视频退化为播放占位）；tzdata：让 TZ 环境变量生效
RUN apk add --no-cache ffmpeg tzdata

# 只拷服务端代码；data/ 与壁纸库由卷挂载，不进镜像
COPY server.mjs ./
COPY lib ./lib
COPY public ./public

# 数据卷与默认壁纸库挂载点（不挂卷也能起，只是数据不持久、壁纸为 0）
RUN mkdir -p /data /wallpapers
VOLUME ["/data"]

EXPOSE 8686
# 服务端用 SIGTERM 优雅退出（server.mjs 里已处理）
STOPSIGNAL SIGTERM

# 健康检查：带 AUTH_TOKEN 时自动附加 Bearer 头，避免容器被误判为 unhealthy
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const port=process.env.PORT||8686;const opts=process.env.AUTH_TOKEN?{headers:{authorization:'Bearer '+process.env.AUTH_TOKEN}}:{};fetch('http://127.0.0.1:'+port+'/api/health',opts).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
