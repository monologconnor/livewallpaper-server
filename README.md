# LiveWallpaper Server（v1）

壁纸索引与播放列表服务端，带原生 WebUI；可部署在任何支持 Docker 或 Node.js 22+ 的主机（NAS、Linux、Windows、K8s）。
**零外部 npm 依赖**：只用 Node.js 内置模块，不需要 `npm install`，镜像里没有 `node_modules`。
视频封面由系统 `ffmpeg` 截帧生成（不是 npm 依赖；没有 ffmpeg 时视频退化为播放占位）。
支持 **多来源订阅（内置来源适配器）**：Pixiv 用户订阅 + **Kemono 创作者订阅（MVP，主要面向 Patreon 创作者）**；点「喜欢该作品」= 把作品所有可保存页保存到当前 Profile 的壁纸库成为普通 Work（本地落盘，不写来源站点收藏）。

Windows 客户端与设计文档在主仓库：https://github.com/GiantappMan/livewallpaper

```
livewallpaper-server/
├── server.mjs          HTTP 服务：路由、/api 网关、/files 文件流、/covers 封面、WebUI 静态托管
├── lib/
│   ├── api.mjs         /api/* 处理函数（健康检查、扫描、壁纸、播放列表、导出、Profile、订阅/任务）
│   ├── profiles.mjs    Profile 注册表、默认迁移、X-Profile / ?profile 解析
│   ├── subscriptions.mjs  订阅 CRUD、作品缓存/TTL、缩略图/头像代理、喜欢=下载落盘任务队列
│   ├── feed-store.mjs  订阅存储（sources/subscriptions/candidates/preferences；原子写）
│   ├── sources/registry.mjs  来源适配器注册表 + SourceAdapter 契约（注册 pixiv、kemono；/api/sources 元数据）
│   ├── sources/pixiv.mjs  Pixiv 适配器：目标解析、公开 AJAX 抓取、限速/重试/超时/凭证读取
│   ├── sources/kemono.mjs Kemono/Pawchive 适配器（默认上游 Pawchive；兼容旧 Kemono）：目标解析、帖子分页/规范化/搜索元数据、entry.server 文件 URL、缩略图 CDN、应用 UA/限速（Pawchive 默认 SFW 显示，旧 Kemono 默认 R-18 锁定）
│   ├── http-client.mjs  统一出站 HTTP 客户端（零依赖；直连/HTTP/HTTPS/SOCKS5 代理、CONNECT/TLS、Basic 认证、gzip/deflate/br 解压、超时/大小上限/错误区分）
│   ├── network-settings.mjs 全局出网代理设置（DATA_DIR/network-settings.json 0600、掩码视图、密码保留/清除、env fallback）
│   ├── covers.mjs      视频封面：ffmpeg 截帧、串行队列、.part 原子写、失败重试
│   ├── scanner.mjs     递归扫描器：类型识别、稳定 id、忽略目录、上限截断、Work（work.json）
│   ├── store.mjs       config.json / playlists.json 读写（原子写 + 损坏自动备份重建）
│   └── errors.mjs      统一 HttpError（转 JSON 错误体）
├── public/
│   ├── index.html      WebUI 骨架
│   ├── app.js          WebUI 交互（原生 JS，无构建；含 Profile 选择器/管理）
│   ├── subscriptions.js  WebUI 订阅页（自动识别来源/添加/浏览/喜欢落盘/当前订阅内搜索/作品详情灯箱/模糊打底/可选 R-18 锁定）
│   └── style.css       深色主题样式
├── data/               运行时数据，不入库：profiles.json、profiles/<id>/{config,playlists,占位,covers,subscription-works,thumbs}、
│                       config.json（全局 server 段）、config.legacy.json（迁移备份）；可选 pixiv-credentials.json（0600）
├── scripts/            build-image.sh / build-image.ps1：镜像构建脚本（支持多架构）
├── Dockerfile          通用镜像：node:22-alpine + ffmpeg + tzdata，多架构
├── .dockerignore       构建上下文排除 data/、node_modules 等
├── docker-compose.yml  通用编排示例
└── README.md
```

## Profile（多场景隔离，R33b）

- 数据：`data/profiles.json`（无全局 active）+ `data/profiles/<id>/{config,playlists,sources,subscriptions,candidates,preferences,covers}`；旧 `config.json`/`playlists.json`/`covers` 首次启动无损迁入 `default`，保留 `config.legacy.json` 可回退。
- 选择：`X-Profile` 请求头首选（WebUI 自动带），媒体/封面 URL 用 `?profile=`；都缺省为 `default`；冲突 400、非法 400、未知 404。
- API：`/api/profiles` CRUD（default 不可删、名称唯一、上限 64）；health/scan/wallpapers/playlists/export/files/covers 全部带 profile 上下文；WebUI 顶栏 Profile 选择器与管理对话框。
- 每 profile 独立索引/扫描队列/封面队列/播放列表/占位订阅存储；启动只扫描 default，其余惰性加载。
- 回退到**旧版 v1 服务端**：停服后把 `config.legacy.json` 复制回 `config.json`（旧 `playlists.json`/`covers/` 一直保留在原处），再启动旧镜像。当前版本下仅改 `config.json` 不会切回单 profile 布局。
- 升级/迁移要点见下文「NAS 首次部署与升级清单」。

## 克隆

```bash
git clone https://github.com/monologconnor/livewallpaper-server.git
cd livewallpaper-server
```

## 快速开始

要求 Node.js **v22+**（`node --version`），无需安装任何依赖。
想看到视频封面还需系统里有 **ffmpeg**（`ffmpeg -version`；Debian/Ubuntu：`apt install ffmpeg`，Alpine：`apk add ffmpeg`）。

```bash
cd livewallpaper-server
node server.mjs
# 浏览器打开 http://localhost:8686
```

首次启动会自动创建 `data/config.json`，默认壁纸库指向 `/wallpapers`（容器路径约定）。
本机跑的时候在 WebUI「设置」里把壁纸库路径改成自己的目录（例如 `/mnt/c/Users/xxx/Pictures/Wallpaper`），
保存后服务端会自动重扫。

### 视频封面

- 启动扫描与每次 `POST /api/scan` 之后，服务端把「视频且还没有封面」的条目丢进后台队列，
  用 `ffmpeg -ss 1 -i <文件> -frames:v 1 -vf scale=640:-2` 截一帧，存成
  `DATA_DIR/profiles/<profileId>/covers/<壁纸id>.jpg`（默认 profile 即 `data/profiles/default/covers/<id>.jpg`）。
- 队列**并发 1** 串行执行，不阻塞 `/api`；首页先显示播放占位，封面生成完刷新即可看到。
- 先写 `<id>.part.jpg` 再 rename，避免客户端读到半截 JPEG；已存在且 >1KB 的封面直接跳过。
- 旧版 v1 的 `data/covers/` 只在首次迁移时尽力复制到 `profiles/default/covers/` 并原样保留作回退；当前版本不再读写它。
- 失败会换 `-ss 0` 重试一次（兼顾时长 <1s 的视频），仍失败只打 WARN 并跳过该文件。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8686` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 配置、播放列表与封面缓存所在目录 |
| `AUTH_TOKEN` | 空（不鉴权） | 设置后 `/api`、`/files`、`/covers` 需要 `Authorization: Bearer <token>`。**启用后当前 Windows 客户端会 401**，详见「部署要点」 |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg 可执行文件路径（不在 PATH 里时指定） |
| `TZ` | `UTC`（镜像内） | 时区（镜像已装 tzdata），如 `Asia/Shanghai`；影响日志/时间显示 |
| `PIXIV_COOKIE` | 空（匿名） | 可选 Pixiv 登录 Cookie（如 `PHPSESSID=...`）；只放服务端 env/凭证文件，绝不进日志/API/仓库。公开作品可匿名读；受限/R-18 可能需要 |
| `PIXIV_CREDENTIALS_FILE` | `$DATA_DIR/pixiv-credentials.json` | 可选凭证文件（JSON `{"cookie":"..."}`，建议 `chmod 600`）；`PIXIV_COOKIE` 优先 |
| `PIXIV_BASE_URL` | `https://www.pixiv.net` | **仅测试用**：指向本地 mock 上游；生产保持默认 |
| `PIXIV_TIMEOUT_MS` / `PIXIV_IMAGE_TIMEOUT_MS` | `15000` / `30000` | 上游 JSON / 图片请求超时（ms） |
| `PIXIV_MAX_RETRIES` / `PIXIV_RETRY_BASE_MS` | `2` / `400` | 瞬时失败（超时、429、5xx）有限重试次数 / 指数退避基数；429 遵守 Retry-After（有上限） |
| `PIXIV_MAX_CONCURRENCY` / `PIXIV_MIN_INTERVAL_MS` | `2` / `150` | 上游并发上限 / 最小请求间隔（礼貌抓取，可按 NAS 出口调整） |
| `PIXIV_CACHE_TTL_MS` | `600000` | 订阅作品缓存有效期（10 分钟）；到期浏览时自动同步（仅启用中的订阅） |
| `PIXIV_MAX_WORKS` / `PIXIV_MAX_PAGES` / `PIXIV_MAX_PAGE_BYTES` | `300` / `200` / `50MB` | 单用户最多抓取作品数 / 单作品页数上限 / 单页图片大小上限 |
| `PIXIV_SAVE_QUEUE_MAX` | `200` | 旧名（兼容）：每 Profile 保存（喜欢落盘）排队上限；新名 `SAVE_QUEUE_MAX` 优先 |
| `SAVE_QUEUE_MAX` | `200`（1..1000；兼容旧名 `PIXIV_SAVE_QUEUE_MAX`） | 所有来源共享的每 Profile 保存队列上限（R59 20→200；每 Profile 同时 1 个 activeJob，等待队列可在队列面板取消/上移/置顶）；满返 429 `save_queue_full` 含上限 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（及小写） | 空 | 可选 env fallback：仅当 `DATA_DIR/network-settings.json` 不存在时作为出网代理；`HTTPS_PROXY` 优先。WebUI 保存过代理设置后（即使 enabled=false）以文件为准，不再使用 env |
| `NO_PROXY`（及小写） | 空 | env fallback 时的直连名单（逗号/空白分隔；支持 `*`、`127.*`、`.internal`、IP/CIDR、`host:port`、`<local>`） |
| `NETWORK_PROXY_ENV_FALLBACK` | `1` | 设为 `0` 禁用上述 env fallback（只使用 WebUI/network-settings.json） |
| `PROXY_TEST_TARGET` / `PROXY_TEST_TIMEOUT_MS` | `www.kemono.cr:443` / `9000` | `POST /api/network-settings/test` 的探测目标（host[:port]；**mock 测试专用覆盖**）与超时（ms，500–30000） |
| `KEMONO_APP_USER_AGENT` | `LiveWallpaper3-Server/1.0 (self-hosted; +https://github.com/monologconnor/livewallpaper-server)` | **Pawchive 模式统一应用 UA**（可覆盖为带联系方式的更明确 UA）；pawchive 文件主机对浏览器 UA 返回 403，禁止伪装浏览器；compose 已透传 |
| `KEMONO_COOKIE` | 空（匿名） | **仅旧 Kemono 模式**（`KEMONO_SITE=kemono` 或旧 base 主机）可选登录 Cookie；Pawchive 模式忽略且不发送。仅 env，只留服务端；不进 API/日志/镜像/仓库 |
| `KEMONO_USER_AGENT`（或 `KEMONO_UA`） | 正常浏览器 UA | **仅旧 Kemono 模式**：可选覆盖旧站请求 UA（若用 `KEMONO_COOKIE`，须与抓 Cookie 的浏览器一致）；Pawchive 模式改用 `KEMONO_APP_USER_AGENT`，compose 仍兼容透传此旧变量 |
| `KEMONO_BASE_URL` | `https://pawchive.pw` | 上游站点/API 基础 URL；默认 **Pawchive**；**仅测试/旧站兼容/自建镜像**时覆盖为 mock 或旧 `https://kemono.cr`（旧站自动进入旧 Kemono 模式） |
| `KEMONO_SITE`（或 `KEMONO_MODE`） | 自动 | 可选 `pawchive` / `kemono` 显式站点模式（mock/镜像用 `KEMONO_SITE=pawchive` 在自定义 base 上启用 Pawchive 语义）；未设时按 base 主机名自动：`pawchive.pw` 及子域 → pawchive；旧 kemono/自定义/其余 → 旧 Kemono 兼容模式 |
| `KEMONO_FILE_BASE` | 同 `KEMONO_BASE_URL` | 仅在文件 entry **没有 `server` 字段**时回退使用：`${KEMONO_FILE_BASE}/data<file.path>`；Pawchive 真实 entry 自带 `server`（`n1-n4.pawchive.pw`）时优先 `${server}/data${path}`；**仅测试/自建镜像**时覆盖 |
| `KEMONO_TIMEOUT_MS` / `KEMONO_IMAGE_TIMEOUT_MS` | `120000`（2 分钟；上限 `600000`） / `300000`（5 分钟；上限 `1800000`） | Kemono/Pawchive JSON API（详情/列表/sync/修复任务开始时详情等所有 API 请求）/ 图片（原图、缩略图、`/previews`、图包作品的直出图/修复页下载）单请求超时（ms）。R58.2 将 API 默认从 15s 提到 2 分钟（慢速代理偶发 >15s；可设 300000–600000，compose 已透传）；R58.1 图片默认 30s→5 分钟（真实 NAS ~95KB/s，1.8–2.2MB 原图需 20–25s+）；旧 Kemono 模式同适配器使用新默认，Pixiv 超时不变；API 超时/图片超时/归档超时互相独立 |
| `KEMONO_MAX_RETRIES` / `KEMONO_RETRY_BASE_MS` / `KEMONO_RETRY_AFTER_MAX_MS` | `2` / `400` / `5000` | 瞬时失败（超时、429、5xx、网络错误）有限重试次数 / 指数退避基数 / Retry-After 上限（ms） |
| `KEMONO_MAX_CONCURRENCY` / `KEMONO_MIN_INTERVAL_MS` | Pawchive：`3` / `1000`；旧 Kemono：`2` / `150` | 上游并发上限 / 最小请求间隔（ms）。**Pawchive 保持 ≤1 请求/秒、活跃 ≤5（R59 默认并发 1→3，env 上限 5；回退串行可设 1）**；所有 API/缩略图/原图都经同一 limiter（start-spacing + 并发）；普通/图包作品 pages 阶段用有界 worker 并行下载（结果按 index 归位、sha256 去重/顺序不变）；旧 Kemono 默认保持 2/150 |
| `KEMONO_CACHE_TTL_MS` | `600000` | Kemono 订阅作品缓存有效期（10 分钟）；到期浏览时自动同步（仅启用中的订阅） |
| `KEMONO_MAX_POSTS` | `500` | 单创作者最多缓存帖子/作品数（1–5000）；超出时标记 `truncated:true` |
| `KEMONO_ASSUME_NSFW` | Pawchive：`0`（默认 SFW/封面自动显示）；旧 Kemono：`1`（默认 R-18 锁定） | 真实列表无 NSFW 标记时的默认：Pawchive 已改为**默认按 SFW 显示**（真实反馈全锁要逐个点太保守）；旧 Kemono 模式保持历史默认锁定。显式设 `1`/`true` 可在两种模式恢复默认锁定；显式设 `0`/`false/no/off` 关闭锁定；显式 `flags.nsfw:false/true` 始终优先 |
| `KEMONO_MAX_PAGES` / `KEMONO_MAX_PAGE_BYTES` / `KEMONO_MAX_THUMB_BYTES` | `2000` / `50MB` / `15MB` | 单帖可保存图片页数上限（R61.9 调为默认 2000、上限 5000，仅 Kemono；真实 730 图大图包可保存；超出 `400 too_many_pages`）/ 单页图片大小上限 / 缩略图代理大小上限 |
| `KEMONO_MAX_ARCHIVE_BYTES` / `KEMONO_MAX_ARCHIVE_ENTRIES` / `KEMONO_MAX_ARCHIVE_UNCOMPRESSED_BYTES` | `2GiB` / `2000` / `2GiB`（上限 `8GiB` / `200000` / `16GiB`） | R58 图包（zip/cbz）下载大小上限 / ZIP 中央目录条目数上限（含目录）/ 解压后声明总大小上限（zip bomb 防护）；R61.9 放行真实 1,594,002,048B zip、1,593,974,897B 解压总量、731 条目。Content-Length/Content-Range 总长在读取响应体前拒绝，流式累计超限立即销毁并清理；超限 job failed `413 archive_too_large` |
| `KEMONO_ARCHIVE_TIMEOUT_MS` | `1800000`（30 分钟；上限 `21600000`=6h） | 图包（zip/cbz）流式下载+断点续传作业整体超时（每次重试共用剩余预算）；compose 已透传，慢代理/大包可按需放宽（真实 1.59GB 约 13–20 分钟，WPF 轮询 48 分钟可用）；其他图片仍用 `KEMONO_IMAGE_TIMEOUT_MS`；图包错误仍为 `archive_*`/`upstream_timeout`/`disk_full` |
| `KEMONO_ARCHIVE_DISK_RESERVE_BYTES` | `67108864`（64MiB；上限 1TiB） | R61.9 磁盘预检预留：下载前/拿到 Content-Range 总长后/解压前用 `statfs` 检查可用字节 ≥ 需求+预留，不足直接 `disk_full` 且不开始下载/解压；写入 `ENOSPC` 同样映射 `disk_full` 并清理；不支持 `statfs` 时跳过预检靠 ENOSPC 兜底 |
| `KEMONO_THUMB_BASE` | Pawchive：`https://img.pawchive.pw`；旧 Kemono：`https://img.kemono.cr` | 缩略图独立 CDN 基址：URL = `${KEMONO_THUMB_BASE}/thumbnail/data<首图 path>`（Pawchive 真实网页端 `https://img.pawchive.pw/thumbnail/data/...`；旧 Kemono 为 `img.kemono.cr`）。显式设置有效时总是用缩略图模板（mock/镜像用）；未设置时仅当 fileBase/base 是真实对应域才用各自默认；自定义 mock/镜像且未设本变量时回退首图原图 URL（旧 mock 兼容） |

```bash
PORT=9000 DATA_DIR=/var/lib/livewallpaper AUTH_TOKEN='一段随机长字符串' node server.mjs
```

## Docker 镜像（通用部署）

镜像名示例 `livewallpaper-server:1.0.0`，支持多架构 `linux/amd64` / `linux/arm64` / `linux/arm/v7`，
群晖、威联通、unRAID、TrueNAS、普通 Linux 和 Windows Docker Desktop 都能跑；镜像不含任何用户数据，
壁纸库与数据全部靠卷挂载。

### 直接 docker run

```bash
docker run -d --name livewallpaper-server \
  --restart unless-stopped \
  -p 8686:8686 \
  -v /srv/livewallpaper/data:/data \
  -v /srv/wallpapers:/wallpapers:ro \
  -e TZ=Asia/Shanghai \
  livewallpaper-server:1.0.0
```

### docker compose

```bash
cd livewallpaper-server
cp .env.example .env        # 编辑 .env：WALLPAPER_DIR 必填；HOST_PORT / TZ 可选；PIXIV_COOKIE 可选（见下）
docker compose up -d --build
docker compose ps           # 应显示 healthy
docker compose logs -f
```

### 构建镜像

```bash
# 当前平台（在 livewallpaper-server/ 目录）
docker build -t livewallpaper-server:1.0.0 .

# 或脚本：多架构构建并推送（IMAGE 可换成 Docker Hub / GHCR 仓库名）
./scripts/build-image.sh --multi --push                                  # Linux / macOS
powershell -File scripts\build-image.ps1 -Multi -Push                    # Windows
```

镜像内已预装 `ffmpeg`（视频封面截帧）与 `tzdata`（`TZ` 生效）；`HEALTHCHECK` 会探测 `/api/health`，
带 `AUTH_TOKEN` 时自动附加 Bearer 头。镜像元数据带 OCI `LABEL`（title/version/source/license）。

### CI 自动构建（可选）

推送到 GitHub 并打 tag `nas-v1.0.0`（或手动触发 `workflow_dispatch`），
`.github/workflows/nas-image.yml` 会构建多架构镜像并推到
`ghcr.io/<owner>/livewallpaper-server:1.0.0` 与 `:latest`。需要仓库 Actions 写包权限。

### NAS 首次部署与升级清单

1. 安装 Docker（群晖 Container Manager / 威联通 Container Station / unRAID / TrueNAS / 普通 Linux 均可）并能运行 `docker compose`。
2. 在 NAS 上准备两个目录：数据目录（必须可写，例如 `/volume1/docker/livewallpaper/data`）、
   壁纸目录（只读挂载，例如 `/volume1/wallpapers`）。
3. `cp .env.example .env`，把 `WALLPAPER_DIR` 改成壁纸目录的**宿主机绝对路径**；按需改 `HOST_PORT`、`TZ`。
   `.env` 已被 `.gitignore` / `.dockerignore` 排除，不会入库也不会进镜像。
4. 在仓库目录执行 `docker compose up -d --build`（首次构建需拉取 `node:22-alpine`、`ffmpeg`、`tzdata`，NAS 需能访问 Docker Hub；
   离线环境可先在别的机器 `docker build` 再 `docker save` / `docker load`）。`docker compose ps` 应显示 `healthy`。
5. 浏览器打开 `http://<NAS-IP>:<HOST_PORT>`（默认 8686）。**没有默认 admin 账号/密码，也没有登录页**；
   不设 `AUTH_TOKEN` 时任何能访问该端口的人都能看图和改播放列表/配置。首次启动自动创建默认 profile 与数据文件。
6. 默认 profile 的壁纸库是容器内 `/wallpapers`（对应 `.env` 的 `WALLPAPER_DIR`）。要加别的库：
   先在 compose `volumes` 里加只读挂载（如 `- /volume1/other:/media:ro`），再到 WebUI「设置 → 当前 Profile → 壁纸库」填 `/media`。
7. 备份整个 `data/` 目录即可；升级时换镜像 tag 重启，`data/` 与壁纸卷保留。
8. **从旧版 v1 升级**：先停服并备份 `data/`，再用新镜像启动。首次启动自动迁移：旧 `config.json` 原样备份为
   `config.legacy.json`，旧 roots/scan、`playlists.json`、`covers/` 迁入 `profiles/default/`；旧 `playlists.json` 与
   `covers/` 原样保留不删，并写 `.migration-profile-v1.json` 标记。迁移后 `data/config.json` 只剩全局 `server` 段。
   回退到旧版 v1 服务端：停服，把 `config.legacy.json` 复制回 `config.json`，再启动旧镜像（旧 playlists/covers 一直在原处）。
9. 建议：端口只在内网/可信网段开放；不要直接把 8686 做公网端口映射（见下方「反向代理 / HTTPS / 大文件」与「安全说明」）。
10. **订阅来源（可选）**：
    - Pixiv：NAS/容器需要能出网访问 `www.pixiv.net`、`i.pximg.net`（443）。公开作品匿名可读；如需 R-18/受限内容或更稳定的访问，可在 `.env` 增加 `PIXIV_COOKIE=...`（compose 已透传），或把 JSON `{"cookie":"..."}` 放到数据卷的 `pixiv-credentials.json` 并 `chmod 600`（容器内 `/data/pixiv-credentials.json`）。不配置也能添加订阅和浏览公开作品，受限错误会明确返回 `auth_required`。
    - Pawchive（Kemono 迁移后的默认上游）：NAS/容器需要能出网访问 `pawchive.pw`、`img.pawchive.pw`、`n1-n4.pawchive.pw`（443；实际以 entry.server 为准）。Pawchive 公开 API 不需要 Cookie/旧 Kemono Cookie；统一使用可辨识应用 UA `KEMONO_APP_USER_AGENT`（默认 `LiveWallpaper3-Server/1.0 (...)`，compose 已透传，可改带联系方式的 UA），**禁止用浏览器 UA 伪装**；默认限速 ≤1 请求/秒、活跃 ≤5（并发 1），大帖 like 会按页耗时，请保持礼貌限速。旧 Kemono（`KEMONO_BASE_URL=https://kemono.cr`/`KEMONO_SITE=kemono`）仍兼容：需要 `kemono.cr`/`img.kemono.cr`/`n*.kemono.cr` 可达；如遇 DDoS-Guard/Cloudflare 403，可配置 `KEMONO_COOKIE` + 与浏览器一致的 `KEMONO_USER_AGENT`/`KEMONO_UA`；改 env 后 `docker compose up -d --force-recreate`。
    - 所有 Cookie 只留在服务端，不会出现在 API/WebUI/日志/镜像/仓库里；不要提交 `.env` 或凭证文件。

### 部署要点

- 容器内默认壁纸库 `/wallpapers`（只读挂载）、数据目录 `/data`（必须可写：配置、播放列表、视频封面）。
- 不挂 `/wallpapers` 也能起，只是壁纸为 0；进 WebUI「设置」把壁纸库路径改成容器内可见的目录
  （如 `/media` 并挂载过去）即可，支持多个 root。
- 宿主机端口可任意改（`-p 9000:8686` 或 `.env` 的 `HOST_PORT=9000`）；`PORT` 只改容器内监听端口。
- 容器以 root 运行，便于直接写 NAS 常见的 bind mount；要降权可加 `--user 1000:1000` 并保证 `/data` 可写。
- 壁纸卷建议 `:ro`：服务端从不写壁纸目录，封面只写 `DATA_DIR/profiles/<id>/covers/`。
- 群晖/威联通：在 Container Manager / Docker 里导入 compose 或使用同样的 `docker run` 参数，
  挂载路径换成 NAS 实际共享路径。Kubernetes：`/data` 挂 PVC、壁纸用只读 hostPath/NFS；存活探针用 `GET /api/health`。
- **鉴权现状（重要）**：当前 Windows 客户端只发送 `X-Profile`，**不发送 `Authorization` 或任何 token**。
  启用 `AUTH_TOKEN` 后客户端对 `/api`、`/files`、`/covers` 的请求会全部返回 401，无法连接（`/api` 只认 Bearer；
  `/files`、`/covers` 的 `?token=` 只方便浏览器 `<img>`/`<video>`，客户端不会带）。
  因此：只给浏览器/WebUI 或脚本访问时再启用；需要 Windows 客户端直连的可信局域网部署请保持 `AUTH_TOKEN` 为空，
  并把端口限制在可信网段；不要给 8686 做公网映射。客户端 token 支持是后续项。
- 公网/外网访问优先用 VPN / Tailscale / WireGuard 等私网接入；若必须用 HTTPS 反代，见下节，并注意反代层的登录
  同样会挡住当前不带凭据的 Windows 客户端（只适合浏览器/WebUI 场景）。WebUI 的 token 存在浏览器 `localStorage`，
  预览/封面 URL 会带 `?token=`（可能进入反代访问日志/浏览器历史），务必 HTTPS 并限制日志访问。

### 反向代理 / HTTPS / 大文件（可选）

视频与图片走 `/files` 原文件流（支持 `Range`）；大文件/视频拖动时不要经过会整段缓存的代理。

Caddy（自动 HTTPS）：

```caddyfile
wallpaper.example.com {
  reverse_proxy 127.0.0.1:8686 {
    flush_interval -1
  }
}
```

Nginx（需已有证书，注意保留 `Range`、关闭响应缓冲、放宽超时）：

```nginx
location / {
  proxy_pass http://127.0.0.1:8686;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Range $http_range;
  proxy_set_header If-Range $http_if_range;
  proxy_buffering off;        # 视频拖动/大文件边读边发
  proxy_read_timeout 3600s;   # 慢速下载大文件
  client_max_body_size 2m;    # API 请求体上限 1MB
}
```

反代就绪后让 8686 只监听回环/内网（如 compose 端口写成 `127.0.0.1:${HOST_PORT:-8686}:8686`，仅本机反代访问），
或在 NAS 防火墙限制来源；公网不要直接暴露 8686。

## REST API（v1）

Base `/api`，响应 `application/json; charset=utf-8`；错误统一 `{"error":{"code":"not_found","message":"..."}}`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `{ok, version, time, roots, wallpaperCount, playlistCount, profile}`（当前 profile 上下文） |
| GET | `/api/config` | 读配置（`server` 全局；`roots`/`scan` 属于当前 profile） |
| PUT | `/api/config` | 改配置，顶层按 key 合并（只传 `roots` 即可），改 `roots` 后自动重扫所选 profile |
| POST | `/api/scan` | 重扫所选 profile：`{scanned, added, removed, durationMs, truncated, profile}` |
| GET | `/api/wallpapers` | 列表，支持 `q`、`type`（Img/Video/AnimatedImg/Work）、`root`、`page`、`size`（size 上限 200） |
| GET | `/api/wallpapers/:id` | 单条 |
| GET | `/api/playlists` | 全部播放列表 |
| POST | `/api/playlists` | 新建 `{name, items?}` → 201 |
| GET | `/api/playlists/:id` | 单条，`?expand=items` 时 `items` 为 Wallpaper 对象（失效成员跳过并给 `missingCount`） |
| PATCH | `/api/playlists/:id` | 改名/设置 `{name?, settings?}`；`settings` 为 partial：只传 `duration` 或 `shuffle` 不会冲掉另一个 |
| PUT | `/api/playlists/:id/items` | 覆盖成员与顺序 `{items:[id]}` |
| DELETE | `/api/playlists/:id` | 删除 → `{ok:true}` |
| GET | `/api/export` | 客户端全量同步快照 `{version, serverTime, wallpapers, playlists, profile}` |
| GET / POST | `/api/profiles` | Profile 列表 / 新建 `{name, roots?, scan?}` → 201（不使用 profile 上下文） |
| GET / PATCH / DELETE | `/api/profiles/:id` | 单条 / 改名 `{name}` / 删除（default 不可删，删除只删服务端数据不碰壁纸库） |
| GET | `/api/sources` | 只读：适配器列表（`pixiv`、`kemono`，含 `displayName/services/capabilities/authRequired/available/authConfigured`）+ `configured` + `sourceStatus.{pixiv,kemono}.{available,authConfigured,services?}` |
| GET / POST | `/api/subscriptions` | 订阅列表 `{schema,readonly:false,total,items,sourceStatus}` / 新建兼容多种 body：`{source:"pixiv"\|"kemono", target, name?}`、`{source:"kemono", service, userId, name?}`、`{input}` 或 `{url}`（无 source 时自动识别；旧调用无 source/target 纯数字默认 Pixiv）→ 201 `{subscription}` |
| POST | `/api/subscriptions/parse` | 服务端离线解析入口：`{input}`（也接受 `url`/`target`）→ 200 `{ok:true,source,sourceName,displayName,target,userId,service?,serviceName?,capabilities}`；失败 400 标准错误 + 顶层 `{ok:false,errorCode,service?}`；不访问上游、不创建订阅 |
| GET / PUT | `/api/network-settings` | 全局出网代理设置（所有 Profile 共用，无需 profile；`X-Profile` 忽略；安全视图不含明文密码/含密码 URL）：`GET` → `{schema,enabled,scheme,host,port,username,hasPassword,passwordSet,noProxy,proxyUrlMasked,configured,updatedAt,source}`；`PUT {enabled, proxyUrl}\|{enabled, scheme, host, port, username?, password?, clearPassword?, noProxy?}` → 200 保存并立即生效（写入 `DATA_DIR/network-settings.json`，0600） |
| POST | `/api/network-settings/test` | 经当前保存的代理（或请求体草稿，不持久化）探测 `PROXY_TEST_TARGET`（默认 `www.kemono.cr:443`）：CONNECT/SOCKS5 握手 + TCP，端口 443 时再做目标 TLS 握手；返回 `{ok, viaProxy, ms, errorCode?, error?}`（代理错误/超时/目标不可达均为 HTTP 200 + `ok:false`；草稿校验错误 400） |
| GET / PATCH / DELETE | `/api/subscriptions/:id` | 单条 `{subscription}` / 改 `{name?, enabled?, intervalMin?}` / 删除 `{deleted:true,id}`（不删除已落盘作品） |
| POST | `/api/subscriptions/:id/sync` | 立即同步该用户作品（更新缓存/lastSyncAt/lastError）→ `{ok,subscription,syncedAt,total,added,removed,...}` |
| GET | `/api/subscriptions/:id/works?page=&pageSize=&q=` | 浏览缓存作品（默认 pageSize 24，上限 50；兼容 `size`；`?refresh=1` 强制同步，`?hideR18=1` 隐藏 R-18；`q` 当前订阅内缓存搜索，空=全部）：`{items,total,unfilteredTotal,query,q,page,pageSize,hasMore,subscription,...}`（分页基于过滤后集合） |
| POST | `/api/subscriptions/:id/works/:sourceId/like[?force=1]` | 喜欢=落盘保存（幂等）：200 `{saved:true,alreadySaved:true,saveState:"saved",inLibrary:true,...}` 或 202 `{saved:false,saveState:"queued",progress:{done,total,phase,...},jobId,workId,inLibrary:false,...}`；R58 `force`（query `?force=1` 或 body `{force:true}`）对已保存含 zip/cbz 但未补全的旧作品执行异步补齐（202 job `repair:true`）；已完整/无图包 → 200 alreadySaved 幂等 |
| GET | `/api/works-save-jobs/:jobId` | 保存任务进度/结果：`{id,status:"queued"|"running"|"done"|"failed",progress,receivedBytes,error,result,...}` |
| GET | `/api/candidates`、`/api/preferences` | 只读（`preferences` 含内部写入的 `kind:"like"` 喜欢/落盘记录）；外部写操作仍 501 `not_implemented` |
| GET | `/files/:rootId/*` | 文件流（HTTP 模式与 WebUI 预览），支持 Range，防目录穿越 |
| GET | `/covers/:id` | 视频封面 JPEG（`id` 为 16 位 hex），404 JSON 表示还没生成 |
| GET | `/thumbs/:subscriptionId/:sourceId` | 多来源订阅作品缩略图的服务端代理/缓存（按订阅来源适配器取上游；R-18 需 `?includeR18=1` 或 `X-Include-R18: 1`；不支持作品 404） |
| GET | `/avatars/:subscriptionId` | 多来源订阅用户/创作者头像的服务端代理/缓存 |
| GET | `/` | WebUI |

约定：

- 壁纸 id = `sha1(rootId + ':' + relPath)` 前 16 位，文件改名才会变。
- 视频壁纸额外带 `cover: {url:"/covers/<id>", mime:"image/jpeg"}`；图片/动图或封面未生成时为 `null`。
- 播放列表 id = `pl_` + 8 位十六进制。
- `expand=items` 时若成员在当前索引里找不到，会被跳过，并额外返回 `missingCount`。
  （播放列表原始 `items` 里的失效 id 不会被静默删除，`PUT /items` 才会真正覆盖。）
- 扫描上限由 `scan.maxFiles` 控制（默认 20000），超出时 `truncated=true` 并跳过剩余文件。
- 除 `/api/profiles*` 外，所有 `/api/*`、`/files/*`、`/covers/*`、`/thumbs/*`、`/avatars/*` 都属于 `X-Profile` 请求头（首选）或 `?profile=` 指定的 profile，缺省为 `default`；两者冲突 400 `profile_conflict`、非法 400 `invalid_profile`、未知 404 `profile_not_found`。没有 header 能力的 URL 需带 `?profile=<id>`。
- `/files`、`/covers`、`/thumbs`、`/avatars` 的 `?token=` 只用于浏览器媒体元素；`/api/*` 只接受 `Authorization: Bearer`。当前 Windows 客户端不发送 token，启用 `AUTH_TOKEN` 前请读「部署要点」。

## Pixiv 用户订阅源（MVP）

> 范围：订阅一个 Pixiv 用户 → 浏览该用户公开的插画/漫画 → 点「喜欢该作品」把作品全部页保存到当前 Profile 的壁纸库（成为普通 Work）。
> **不做**：Pixiv 站内 like/收藏、客户端登录、批量下载、取消已保存作品、ugoira 动图保存、定时自动同步（当前为手动/缓存 TTL 惰性同步）、多来源（当前仅 `pixiv`）。

### 凭证（可选；只留服务端）

- 公开作品匿名可读。受限/R-18 内容上游要求登录时返回 `403 auth_required`，不会崩溃或绕过限制。
- 提供方式（任选其一，`PIXIV_COOKIE` 环境变量优先）：
  1. 环境变量 `PIXIV_COOKIE`（`.env` / compose 已透传；`docker run -e PIXIV_COOKIE=...`）；
  2. 文件 `PIXIV_CREDENTIALS_FILE`（默认 `DATA_DIR/pixiv-credentials.json`），内容 `{"cookie":"PHPSESSID=..."}`，建议权限 `0600`
     （权限过宽会在首次请求时告警，但不会打印内容）。
- 服务端只在请求 Pixiv 上游（同源或 `pixiv.net`/`pximg.net` 域）时附带 Cookie；不写 profile JSON、不进 API 响应、不进日志、不进镜像。
  `.gitignore`/`.dockerignore` 已排除 `.env`；`data/` 本就不入库，请勿提交凭证文件。
- 上游地址 `PIXIV_BASE_URL` 默认 `https://www.pixiv.net`，**仅测试时**指向本地 mock（自动化测试完全不访问真实 Pixiv）。

### 最终 API 契约（与客户端 UX 对齐；细节以 `lib/api.mjs` 实现为准）

所有路径带当前 `X-Profile`（缺省 `default`）；错误沿用 `{"error":{"code","message",...}}`（如 `already_subscribed` 同时带 `error.existingId` 与顶层 `existingId`）。

- `POST /api/subscriptions` body `{source:"pixiv", target, name?}`（`target` 可为数字 ID/字符串、`https://www.pixiv.net/users/<id>` 用户主页 URL；不支持作品链接/按用户名解析；`name` 为备注，≤40 字）
  → `201 {subscription}`；`409 already_subscribed`（带 `existingId`）；`400 invalid_target/invalid_source/unsupported_source/invalid_name/invalid_interval`；`404 user_not_found`；`403 auth_required`；`429 rate_limited`；`504 upstream_timeout`；`502 upstream_error/upstream_bad_response`。
- `GET /api/subscriptions` → `{schema:1, readonly:false, total, items:[Subscription], sourceStatus:{pixiv:{available,authConfigured}}}`（按添加顺序）。
- `GET /api/subscriptions/:id` → `{subscription}`；未知 id → `404 not_found`。
- `PATCH /api/subscriptions/:id` body `{name?, enabled?, intervalMin?}`（`name` 可空字符串清除备注；`enabled` 仅影响后续自动同步，不删缓存/作品；`intervalMin` 5–10080 分钟）→ `{subscription}`。
- `DELETE /api/subscriptions/:id` → `{deleted:true, ok:true, id}`；未知 → `404 not_found`。只删订阅与缓存/缩略图，**不删除已落盘作品**。
- `POST /api/subscriptions/:id/sync` body `{}` → `200 {ok:true, subscription, syncedAt, total, totalIds, truncated, skipped, added, removed}`；失败会写入 `lastError` 并返回对应上游错误码。
- `GET /api/subscriptions/:id/works?page=1&pageSize=24&q=`（`pageSize` 默认 24、上限 50；兼容 `size`；`refresh=1` 强制同步；`hideR18=1` 隐藏 R-18；`q`/别名 `query` 当前订阅内搜索）
  → `{schema:1, subscriptionId, subscription:Subscription, total, unfilteredTotal, query, q, page, pageSize, size, hasMore, items:[WorkItem], r18Count, r18Hidden, fetchedAt, stale, truncated, lastSyncAt, error}`。
  **`q` 语义**：仅过滤当前订阅的缓存 `works`（不调用上游搜索、不增加上游请求；缓存缺失/TTL 到期/旧 site 仍按既有自动同步一次后再过滤）；`q` 空/缺省/全空白=全部；`trim` 后最多 100 字符（超出截断，回显截断后的 `query`/`q`）；**大小写不敏感**（Unicode `toLowerCase`）；对 `title`、`author`、`tags[]`（字符串项）、`sourceId` 各字段做**字面量子串包含** OR 匹配（不使用 RegExp，`.`/`[`/`(`/`\` 等特殊字符安全；null/非字符串安全跳过）；支持中文/英文/空格整串。`total` = 匹配总数（受 `hideR18=1` 的可见集合影响），`hasMore` 基于过滤后集合与 page/pageSize 计算，page 越界返回 `items:[]`、`hasMore:false`、`total` 仍为匹配总数；`unfilteredTotal` 为未过滤可见总数；`r18Count/r18Hidden`、保存状态/任务进度/缓存/R-18 gate 不受 q 影响。
  缓存缺失/TTL 到期且订阅 `enabled` 时自动同步；自动同步失败但已有旧缓存 → 返回旧缓存并带 `stale:true` + `error:{code,message}`；无缓存则直接返回错误（`auth_required`/`rate_limited`/`upstream_timeout`/`upstream_error`…）。
- `POST /api/subscriptions/:id/works/:sourceId/like` body 可空（`{allowR18?:true, force?:true}`；`force` 也可用 query `?force=1`；`allowR18` 仅为兼容，不强制；`like` 调用本身即用户显式操作，不自动保存任何作品；R58 `force` 见图包说明）
  → 已落盘/已存在本地同 id：`200 {saved:true, alreadySaved:true, saveState:"saved", saved..., inLibrary:true, workId, jobId:null, job:null}`；
  新任务或已有进行中任务：`202 {saved:false, alreadySaved:false, alreadySaving, repair?:boolean, saveState:"queued", progress:{done,total,phase,doneBytes?,totalBytes?,archiveIndex?,archiveCount?}, workId, subscriptionId, inLibrary:false, jobId, job}`。图包作品/修复进行中 `repair:true`；同一作品修复中重复 `force` 返回 `alreadySaving:true` 与同一 jobId（不双跑）。
  幂等：重复点击返回现有状态/任务，不重复下载；失败后可再次调用重试（新任务）。
  错误：`400 invalid_work_id/unsupported_work/too_many_pages`，`404 not_found/work_not_found`，`409 no_library_root/library_root_missing/library_root_not_writable/work_dir_conflict`，`429 save_queue_full`。
- `GET /api/works-save-jobs/:jobId` → `{id, subscriptionId, sourceId, workId, status:"queued"|"running"|"done"|"failed", repair:boolean, progress:{done,total,phase:"pages"|"archive_download"|"archive_extract"|"finalizing", doneBytes?, totalBytes?, archiveIndex?, archiveCount?, archiveImageCount?}, receivedBytes, createdAt, updatedAt, startedAt, finishedAt, error:null|{code,message,causeCode?}, result:null|{saved,alreadySaved,repaired?,workId,subscriptionId,workDir,pageCount,sizeBytes,quality:{original,regular},fallbacks:[],warning,archiveIncluded?,archivesIncluded?:[{name,imageCount}],archiveCount?}}`；未知/非法 id → `404 job_not_found`（任务记录仅保留在当前服务进程内，最近 100 条）。**R58 progress 阶段**：`pages`（直出图下载/进度 done/total；archive-only 可能 0）→ `archive_download`（`doneBytes/totalBytes` 图包字节进度，`archiveIndex/archiveCount` 1-based）→ `archive_extract`（解析中央目录后 `total` 更新为图包图片数/最终页数；解压/CRC/大小校验）→ `finalizing`（按最终去重排序页列表写 p0..pN，done 0→total；完成时 total=最终页数，如 40）。无图包普通作品仍为 `pages → finalizing`，旧 `{done,total}` 语义保留。
- `GET /api/sources` → `{schema:1, readonly:true, adapters:[{id:"pixiv",name:"Pixiv",displayName:"Pixiv",description,capabilities:["subscribe","browse","like","thumbnail"],services:[],authRequired:false,available:true,authConfigured:false},{id:"kemono",name:"Kemono",displayName:"Kemono",description,capabilities:[...],services:["patreon",...],authRequired:false,available:true,authConfigured:false}], configured:[], sourceStatus:{pixiv:{available:true,authConfigured:false},kemono:{available:true,authConfigured:false,services:[...]}}}`（多来源元数据/解析完整契约见下文「多来源订阅泛化与 Kemono…」）。
- `GET /api/preferences` → `{schema:1, readonly:true, total, items}`：包含 `{id:"like:pixiv:<sourceId>", kind:"like", source:"pixiv", sourceId, workId:"pixiv:<id>", sourceUrl, subscriptionId, saved:true, likedAt, savedAt, jobId?}`。外部 `POST/PATCH/DELETE` 仍 `501 not_implemented`；`/api/candidates` 仍为空只读占位。
- `GET /thumbs/:subscriptionId/:sourceId`（兼容 `?profile=&token=`；R-18 需 `?includeR18=1` 或 `X-Include-R18: 1`，否则 `403 r18_not_allowed`）→ 图片流（服务端代抓并缓存 `profiles/<id>/thumbs/<subId>__<sourceId>.bin`）。
- `GET /avatars/:subscriptionId`（兼容 `?profile=&token=`）→ 头像流（服务端代抓并缓存）；API 返回的 `avatarUrl` 为 `/avatars/<subId>` 代理路径，不是 Pixiv 上游 URL。
- `GET /previews/:subscriptionId/:sourceId/:pageIndex`（原图页预览代理；兼容 `?profile=<profileId>` 或 `X-Profile` 头、`?token=`/鉴权同 `/thumbs`；R-18 需 `?includeR18=1` 或 `X-Include-R18: 1`）→ 图片流（原图页字节 + magic 嗅探后的正确 `Content-Type`，`Cache-Control: private, max-age=3600`；支持 GET/HEAD）。`pageIndex` 0-based 整数，范围 `0..pageCount-1`；只读当前 profile 该订阅缓存 `pages[].originalUrl`（Pixiv 同），经适配器 `downloadBinary`（Pawchive 应用 UA/1 req·s 限速/代理/重定向；不是缩略图）；`maxBytes=对应该来源 maxPageBytes`；缓存到 `profiles/<profile>/thumbs/preview__<subId>__<sourceId>__<idx>.<ext>`（二次命中直接返回，写缓存原子 rename；删除订阅时一并清理）。**不写壁纸库、不触发 rescan/export、不自动 like/保存**。错误：`400 invalid_page`（pageIndex 非非负整数）；`404 work_not_found`（作品不在缓存/非法 id），`404 preview_not_found`（不支持/无页/越界/页无 originalUrl）；`403 r18_not_allowed`（isR18=true 且未显式 includeR18，**先于读缓存/上游请求**）；`404 profile_not_found`/`401 unauthorized` 同其他媒体；上游错误透传：`429 rate_limited`、`502 upstream_forbidden`、`502 upstream_bad_response`（非图片内容）、`504 upstream_timeout`、`502 upstream_unreachable`/`upstream_error`、`413 download_too_large`、`proxy_*` 等；响应/错误不包含上游 URL/Cookie。缓存缺失/旧 site 不匹配时自动重同步（与 `works`/`thumbs` 一致）。

**Subscription 字段**：`id`（`sub_` + sha1(`pixiv:<userId>`) 前 12 位，稳定）、`source:"pixiv"`、`target`、`userId`、`name`（备注，可 `null`）、`displayName`（Pixiv 用户名）、`avatarUrl`（`/avatars/<id>` 或 `null`）、`enabled`、`intervalMin`、`lastSyncAt`、`lastError`（`null` 或 `{code,message,at}`）、`syncState`/`state`（`idle|syncing|ready|error`）、`worksCount`、`createdAt`、`updatedAt`。

**WorkItem 字段**：`source:"pixiv"`、`sourceId`、`title`、`author`、`authorId`、`pageCount`、`isR18`（别名 `r18`）、`xRestrict`、`illustType`、`workType`（`illust|manga|ugoira`）、`thumbUrl`/`thumbnail`/`previewUrl`（均为服务端代理路径 `/thumbs/<subId>/<sourceId>`；R-18 自动带 `?includeR18=1`，客户端在用户揭示封面之前不得请求）、`sourceUrl`、`tags`、`createTime`、`width`/`height`、`supported`/`unsupportedReason`（ugoira 或页面不完整为 `false`）、`workId`（`pixiv:<id>`）、`saveState`（`not_saved|queued|downloading|saved|failed`）、`saved`（已喜欢/已落盘唯一真值；`liked` 为别名）、`inLibrary`（当前 export/索引可见）、`progress`（`{done,total}` 或 `null`）、`error`（失败时 `{code,message}`）、`savedAt`。不返回内部 `pages`/上游图片 URL/任何凭证。**R58 图包字段（Kemono/Pawchive）**：`hasArchives:boolean`、`archiveCount:number`、`archiveNames:string[]`（仅文件名）、`archiveIncluded:boolean`（已保存且 work.json 已含全部图包）、`needsArchiveRepair:boolean`（已保存且有图包但未包含/页数不足/有重复 → 可供 UI 显示「补全图包」）、`repairing:boolean`（修复 job 进行中）、`archivesIncluded:[{name,imageCount}]`、`unsupportedArchives:string[]`（rar/7z 等，不支持）、`duplicateDirectCount`（直出重复次数）；`progress` 透传扩展字段（phase/doneBytes/totalBytes/archiveIndex/archiveCount，旧客户端可忽略）；不暴露 zip 上游 URL/server/Cookie。

**错误码速查**：`invalid_target`/`invalid_source`/`unsupported_source`/`invalid_post_url`/`unsupported_service`/`invalid_name`/`invalid_interval`/`invalid_enabled`/`invalid_work_id`/`invalid_body`（400）；`already_subscribed`（409，带 `existingId`）；`user_not_found`（Pixiv 404）；`creator_not_found`（Kemono 404）；`auth_required`（Pixiv 403，需配置 Pixiv 凭证或上游受限）；`cloudflare_blocked`（Kemono 502，需检查 Cookie/访问策略）；`upstream_unreachable`/`upstream_error`/`upstream_bad_response`/`upstream_forbidden`（502）；`rate_limited`（429）；`upstream_timeout`（504）；`download_too_large`（413）；`work_not_found`（404）；`unsupported_work`/`too_many_pages`（400）；`no_library_root`/`library_root_missing`/`library_root_not_writable`/`work_dir_conflict`（409）；`save_queue_full`（429）；任务 `error.code`：`download_failed`（含 `causeCode`：`upstream_forbidden/upstream_not_found/invalid_image/download_too_large/...`）、`auth_required`、`cloudflare_blocked`、`upstream_timeout`、`upstream_unreachable`、`upstream_error`、`disk_full`、`rate_limited`、`unsupported_work`、`work_dir_conflict`、`no_library_root` 等；`job_not_found`（404）。Kemono 完整错误/unsupportedReason 枚举见下一节。

### R-18 / 版权与合规

- **R-18 策略**：列表默认返回全部作品元数据，R-18 项带 `isR18:true` 标记；**不会自动保存/下载**。缩略图代理对 R-18 要求显式 `includeR18=1`（API 返回的 R-18 `thumbUrl` 已含该参数），WebUI 默认不加载 R-18 封面，用户点「显示封面」后才请求；`like` 只有在用户显式调用时才下载（受限内容若上游要求登录仍返回 `auth_required`，不绕过登录/付费墙）。
- 仅用于个人、自担合规责任：请遵守 Pixiv 服务条款与作者版权/使用规约；不要公开再分发、商用或大规模抓取。保持默认限速（并发 2、最小间隔 150ms），NAS 出口繁忙时可调大 `PIXIV_MIN_INTERVAL_MS`/调小并发。
- Pixiv 网页 AJAX 接口并非正式公开 API，可能变更或限流；失败会明确报错并保留已有缓存/已落盘作品。

### 喜欢=落盘的落盘布局与策略

- 目标目录 = 当前 Profile 的 **`roots[0]`**（第一个壁纸库）下 `works/pixiv_<illustId>/`；无 roots/目录不存在/不可写分别返回 `no_library_root`/`library_root_missing`/`library_root_not_writable`。只写 `works/pixiv_<数字id>/`（id 只允许数字，天然防 `..`/路径注入）。
- 临时目录 `works/.tmp-pixiv_<id>-<jobId>/`（扫描器忽略 `.` 开头目录）→ 所有页下载并校验成功、写 `work.json` → 同文件系统 `rename` 成正式目录；任何失败都会清理临时目录，**不暴露半成品 Work**；成功后自动触发当前 profile 重扫，`/api/export`、`/api/wallpapers` 立即出现该 Work（无需重启）。
- 原图优先 `original`；仅当 original 返回 403/404/410 时回退 `regular`（并在任务结果 `fallbacks` 与 `work.json.pages[].quality="regular"` 记录）；两者都失败 → 任务失败 `download_failed`，不降级为部分保存。每页校验 magic（JPEG/PNG/GIF/WebP/BMP/AVIF）、大小上限（默认 50MB）、页数上限（默认 200）；不支持的 ugoira/页面不完整作品标记 `supported:false` 并拒绝保存。
- 已有同 id（当前索引已存在 `pixiv:<id>` Work 或目标目录已是合法同作品）→ 幂等 `alreadySaved`，不覆盖、不重新下载，同时补写喜欢记录；目标目录已存在但不是同一作品（缺/坏 `work.json` 或 id 不符）→ `409 work_dir_conflict`，不盲写覆盖用户已有文件。
- 任务队列每 Profile 并发 1、最多排队 20；任务/进度保存在当前服务进程内存（重启后已落盘作品与喜欢记录仍在，未完成任务不恢复）。
- `work.json` 样例（schema 1，与 `Wallpaper.FromWork`/scanner 兼容）：

```json
{
  "schema": 1,
  "id": "pixiv:2001",
  "source": "pixiv",
  "sourceId": "2001",
  "title": "多页作品 A",
  "author": "测试画师",
  "authorId": "1001",
  "sourceUrl": "https://www.pixiv.net/artworks/2001",
  "cover": "p0.png",
  "pageCount": 2,
  "pages": [
    { "page": 0, "file": "p0.png", "originalName": "2001_p0.png", "quality": "original" },
    { "page": 1, "file": "p1.gif", "originalName": "2001_p1.gif", "quality": "original" }
  ],
  "missingPages": [],
  "tags": ["壁纸", "原创"],
  "createTime": "2025-01-04T15:00:00.000Z",
  "xRestrict": 0,
  "illustType": 0,
  "state": "local",
  "subscriptionId": "sub_xxxxxxxxxxxx",
  "savedAt": "2026-12-23T...",
  "createdAt": "2026-12-23T...",
  "updatedAt": "2026-12-23T..."
}
```

- 每 Profile 文件：`subscriptions.json`（订阅列表）、`preferences.json`（like 记录）、`subscription-works/<subId>.json`（作品缓存；含内部下载 URL，**API 不透出**）、`thumbs/<subId>__<sourceId>.bin` 与 `thumbs/avatar__<subId>.bin`（缩略图/头像缓存）。旧 R33a 的 `{schema:1, items:[]}` / 旧数组格式无需迁移，直接兼容。

## 多来源订阅泛化与 Kemono / Patreon 创作者（MVP）

> 本轮把 R51 的 Pixiv 硬编码拆为 **内置来源适配器插件**：`lib/sources/*.mjs` + `lib/sources/registry.mjs` + 统一 `SourceAdapter` 契约；`SubscriptionService`（`lib/subscriptions.mjs`）不再按来源写分支，而是调用适配器的 `parseTarget/resolveCreator/listWorks/getWorkDetail/workIdFor/workDirFor/sourceUrlFor/isValidSourceId/downloadAsset/authConfigured/status`（旧名 `resolveUser/fetchWorks/fetchWorkDetail/downloadBinary` 作为别名保留），来源相关错误码与限额/展示名由适配器给出。
> 当前内置：`pixiv`（旧行为、旧数据、旧接口兼容）、`kemono`。未来加来源：新建 `lib/sources/<id>.mjs` 实现契约 → `server.mjs` 注册并加入 `sourceAdapters`；客户端通过 `/api/sources` + `/api/subscriptions/parse` 发现来源，不需硬编码新来源。
> **RSS / RSSHub 本轮不实现**：以后如需只作为可选的 `rss` 长尾适配器（仅最新条目、没有全量历史目录/关注同步），不改变核心与客户端。

### `/api/sources` 元数据与来源状态

- `GET /api/sources` → `adapters` 按注册顺序（`pixiv`、`kemono`），每项：`{id, name, displayName, description, capabilities, services, authRequired, available, authConfigured}`。
  - `pixiv`: `services: []`、`authRequired:false`、`available:true`、`authConfigured` 取决于 `PIXIV_COOKIE`/凭证文件；`capabilities` 保持 `["subscribe","browse","like","thumbnail"]`。
  - `kemono`: `id`/`name` 保持 `kemono`/`Kemono`（默认上游已切 Pawchive；兼容旧客户端/旧订阅）；`services: ["patreon","fanbox","fantia","gumroad","subscribestar","discord","dlsite","boosty","afdian"]`（白名单；MVP 主要验证 Patreon）、`authRequired:false`、`available:true`；`sourceStatus.kemono.site` 为 `pawchive` 或 `kemono`；Pawchive 模式 `authConfigured:false`（忽略旧 Cookie）；仅旧 Kemono 模式 `authConfigured` 取决于 `KEMONO_COOKIE`；同样 4 个 capabilities。
- `sourceStatus`: `pixiv:{available,authConfigured}`；`kemono:{available,authConfigured,services:[...]}`。
- 来源展示字段：订阅视图与作品项都带 `source`（`pixiv|kemono`）与 `sourceName`；Kemono 另有 `service`、`serviceName`（如 `patreon` / `Patreon`）；订阅视图保留 `target/userId/service/displayName/avatarUrl/enabled/intervalMin/lastSyncAt/lastError/syncState/state/worksCount/createdAt/updatedAt`。

### 服务端解析入口 `POST /api/subscriptions/parse`

- 请求：`{ "input": "..." }`（也接受 `url` 或 `target` 字段）；**纯本地解析，不访问上游、不创建订阅**。
- 成功 200：`{ "ok": true, "source": "pixiv|kemono", "sourceName": "Pixiv|Kemono", "displayName": "…", "target": "<canonical>", "userId": "<id>", "service"?: "patreon", "serviceName"?: "Patreon", "capabilities": [...] }`。
- 失败 400：标准错误结构 `{ "error": { "code": "...", "message": "..." }, "ok": false, "errorCode": "...", "service"?: "..." }`（`error.code` 与顶层 `errorCode` 同值；`service` 细节在 `unsupported_service` 时给出）。
- 自动识别顺序：先匹配 `pixiv`，再 `kemono`；无法识别返回 `invalid_target`。具体优先规则：
  - **纯数字默认 Pixiv**（例：`"1001"` → `source:pixiv,target:"1001"`）；Kemono 纯数字默认 Patreon 仅在显式 `source:"kemono"` 或 `service:userId` 时生效。
  - `https://www.pixiv.net/users/<id>`（旧 R51 规则）→ Pixiv。
  - `https://kemono.cr/patreon/user/<id>`（可无协议/`www.`/尾斜杠/query/hash；兼容 `kemono.su`/`kemono.party` 旧镜像域）→ Kemono `target:"patreon:<id>"`。
  - `patreon:<id>` / `<service>:<userId>`（service 白名单内）→ Kemono `target:"<service>:<userId>"`。
  - `/<service>/user/<id>/post/<postId>` 帖子链接 → **400 `invalid_post_url`**，提示填写创作者主页链接或 `service:userId`。
  - 非白名单 service（如 `onlyfans`）→ **400 `unsupported_service`**（`service` 详情）。
  - 其它域名/多余路径/非法字符/路径穿越 → **400 `invalid_target`**。
- `POST /api/subscriptions` 也接受 `{input}` 或 `{url}`（无 `source` 时自动识别）；仍兼容 `{source,target,name?}`、`{source:"kemono",service,userId,name?}`。旧调用完全省略 `source` 且用 `target`（如纯数字 Pixiv）→ 默认 Pixiv。未知 `source` → `400 unsupported_source`。

### Kemono / Pawchive 适配器（`lib/sources/kemono.mjs`；默认上游 Pawchive，兼容旧 Kemono）

> **2026-12-24 迁移**：Kemono 已迁移到 **Pawchive**（用户新地址 `https://pawchive.pw/patreon/user/146566587`，官方 API/schema `https://pawchive.pw/api/schema`，server `https://pawchive.pw/api/v1`）。适配器默认 base/file/thumb 已切到 Pawchive，同时保留旧 `kemono.cr` 链接与旧 mock/旧站兼容。来源 `source` 仍为 `"kemono"`、订阅 target 仍 `"patreon:<id>"`、`workId` 仍 `"kemono:<service>:<postId>"`、落盘目录仍 `works/kemono_<service>_<postId>/`、`/api/sources` 的 `id/name` 仍 `kemono/Kemono`（保证现有订阅、旧缓存、客户端/WebUI 兼容；`sourceStatus.kemono.site` 给出 `pawchive|kemono`，`adapter.description` 标注 Pawchive）。默认 canonical 原帖 URL 为 `https://pawchive.pw/<service>/user/<id>/post/<postId>`；旧 Kemono 模式仍为 `https://kemono.cr/...`。

- **站点模式**：`KEMONO_BASE_URL` 默认 `https://pawchive.pw`。未设 `KEMONO_SITE`/`KEMONO_MODE` 时按 base 主机名自动：`pawchive.pw` 及子域 → **pawchive 模式**；旧 `kemono.cr/su/party`、自定义 mock/镜像/其它 → **旧 Kemono 兼容模式**。显式 `KEMONO_SITE=pawchive` 可在自定义 mock/镜像 base 上启用 Pawchive 语义；`KEMONO_SITE=kemono` 强制旧模式。旧站/mock 测试在 `KEMONO_BASE_URL=<mock>` 未设 `KEMONO_SITE` 时仍走旧行为。
- **目标解析（parseTarget）**：接受 `https://pawchive.pw/<service>/user/<userId>`（含 `www.`/无协议 `pawchive.pw/...`/尾斜杠/query/hash、`patreon:<userId>`、纯数字在显式 `source:"kemono"` 下默认 patreon）、**也继续接受旧 `https://kemono.cr` / `kemono.su` / `kemono.party` 用户链接**（映射到同一 target `patreon:<userId>`）；`/post/<postId>` 帖子链接仍 `400 invalid_post_url`；service 白名单不变（`patreon,fanbox,fantia,gumroad,subscribestar,discord,dlsite,boosty,afdian`）；其它域名/`evil.example`/路径穿越 → `400 invalid_target`；非白名单 service → `400 unsupported_service`。`POST /api/subscriptions/parse` 同步支持上述全部形式。
- **上游端点（Pawchive 实测形态 + 旧 Kemono 兼容）**：
  - **创作者资料**：`GET {KEMONO_BASE_URL}/api/v1/<service>/user/<userId>/profile`。Pawchive 返回 200 **明文 JSON**（非 gzip；兼容 gzip——`http-client` 仍支持 gzip/deflate/br 解压），典型 `{id,name:"FM",service:"patreon",ever_imported:true}`（无 avatar → `avatarUrl:null`；无 `post_count` 也不影响）；旧 Kemono 返回 gzip JSON。`/profile` 404 时回退旧 `/api/v1/<service>/user/<userId>`（旧 mock/旧镜像兼容）；仅两者都 404 才 `404 creator_not_found`。
  - **帖子列表**：`GET {KEMONO_BASE_URL}/api/v1/<service>/user/<userId>/posts?o=<offset>`（每页 50；`o=` 空=0；Pawchive 实测 `o=50/100/150/200/250` 有数据，`o=300+` 返回 **200 `[]`**）。适配器仍先探测 `o=`（空）再从 `o=0,50,100...` 固定步长拉取、按 `post.id` 去重合并，遇 `[]` 空页正常结束；旧 Kemono 的 `400 {"error":"Offset N is bigger than total count M."}` 仍识别为 `offset_exceeded` 正常结束（见 `3a29a7a`）。不以短页提前停；上限 `KEMONO_MAX_POSTS`（默认 500，Pawchive FM 约 260+ 帖应小于上限；超出 `truncated:true`）。真实 Pawchive 列表字段 union：`id,user,service,title,content,embed,shared_file,added,published,edited,file,attachments,captions,detail_fetched,has_full,origin,poll,preview_state,tags`（**无 flags/nsfw**）。
  - **帖子详情**：优先**Pawchive 官方 schema 新版路径** `GET {KEMONO_BASE_URL}/api/v1/<service>/user/<creatorId>/post/<postId>`（返回完整 post，含 file/attachments/tags 等）；该路径失败（非网络/代理/限流错误的 404 或无效帖体）再尝试旧 `GET /api/v1/<service>/post/<postId>`；仍无效（旧站 stub `{service,artist_id,post_id}` / 旧 mock 仅实现旧路径）再回退 `fetchWorks` 从该创作者 posts 列表分页查找并规范化；全部找不到才 `404 work_not_found`。网络/代理/限流/坏响应等错误照常上抛。
  - **字段映射**：`sourceId=post.id`、`workId="kemono:<service>:<postId>"`、`title=post.title` 或 `未命名帖子 <id>`、`author` 用订阅 `displayName`（如 `FM`）/旧字段回退、`authorId=userId`、`sourceUrl=<canonical site>/<service>/user/<userId>/post/<postId>`、`createTime` 取 `published`（回退 `added/edited`）、`tags = post.tags`（真实数组，去重/仅字符串/最多 100；旧 mock 无 tags → `[]`）、`isR18/r18/xRestrict` 见下、`width/height:null`。`content/embed/shared_file/captions` 本轮不解析/不透出。
  - **分页末尾空数组 vs 旧 400**：Pawchive `o=300+` → 200 `[]` → 正常结束；旧 Kemono `o=150`（145 帖）→ 400 `Offset ...` → `offset_exceeded` 正常结束；非分页类 400 仍 `upstream_error`。
- **NSFW 默认（Pawchive 浏览体验调整）**：Pawchive 与旧 Kemono 真实列表都没有 `flags/nsfw`。规则：若帖子有显式布尔元数据（`flags.nsfw/r18/sensitive`、`post.nsfw/r18/isR18/sensitive`）按显式值（任一 true → R-18；全 false → SFW）；完全无显式元数据时：**Pawchive 模式默认按 SFW 显示**（`isR18/r18=false`、`xRestrict=0`、`thumbUrl/previewUrl` 不带 `includeR18=1`、`/thumbs` 无 include 即 200，封面自动加载；用户真实反馈此前默认全锁过保守），**旧 Kemono 模式保持历史默认按 R-18 锁定**（`isR18/r18=true`、`xRestrict=1`、`thumbUrl/previewUrl` 带 `?includeR18=1`、`/thumbs` 未显式 `includeR18` 先 403）。显式 `KEMONO_ASSUME_NSFW=1`（或 `true`）可在两种模式恢复锁定（Pawchive 无标记帖改按 R-18）；显式 `KEMONO_ASSUME_NSFW=0`（或 `false/no/off`）关闭锁定；显式 `flags.nsfw:false/true` 始终优先。Pawchive 显式 `flags.nsfw=true` 的帖子仍 `isR18=true`，`/thumbs`、`/previews` 均需 `?includeR18=1`/`X-Include-R18: 1`；WebUI 仍保留「显示封面」门槛与 R-18 徽标。
- **文件 URL（entry.server）**：Pawchive `file`/`attachments` 带 `server`（如 `https://n2.pawchive.pw`，n1-n4）。`fileUrlFor(entry)`：若 `entry.server` 存在 → `${server}/data${path}`（去 server 尾斜杠；path 例 `/260/a3/<hash>.png` → `https://n2.pawchive.pw/data/260/a3/<hash>.png`；若 path 已 `/data/` 开头则不重复 data；可加 `?f=` 非必需本轮不加）；无 `server` 时旧逻辑 `${fileBase}/data${path}`（`KEMONO_FILE_BASE` 缺省同 base；Pawchive 实测无 server 帖可用此回退）。`pages[].originalUrl` 保存原图 URL（like/保存原始质量，绝不用缩略图冒充原图）；`file/attachments` 中非图片（zip/pdf/视频）仍排除。
- **缩略图/头像**：`thumbUrl/previewUrl = /thumbs/<subscriptionId>/<postId>`（R-18 带 `?includeR18=1`）。**缩略图独立 CDN**：`upstreamThumbUrl = ${KEMONO_THUMB_BASE}/thumbnail/data<首图 entry.path>`；Pawchive 默认 `KEMONO_THUMB_BASE=https://img.pawchive.pw`（真实 URL `https://img.pawchive.pw/thumbnail/data/260/a3/...png` → 200，字节 RIFF/WebP 但上游 `content-type: image/png`）；旧 Kemono 默认 `https://img.kemono.cr`。显式有效 `KEMONO_THUMB_BASE` 总是启用模板（mock/镜像用）；未设时仅当 fileBase/base 是真实对应域用默认；自定义 mock/fileBase 且未显式设 → 回退首图原图 URL（旧 mock 兼容）。`/thumbs` 仍由 `subscriptions.getThumbnail` 读取 `upstreamThumbUrl` 代抓并缓存到 `thumbs/<subId>__<sourceId>.bin`，大小上限 `KEMONO_MAX_THUMB_BYTES`（默认 15MB）；按 magic 嗅探真实类型：Pawchive 缩略图返回 **`image/webp`**（上游头是 `image/png` 但字节是 WebP，不能依赖原 ctype），旧 Kemono 的 JPEG 字节同理返回 `image/jpeg`。旧缓存通过 `thumbnailUrlForWork(work)` 从 `pages[0].thumbnailPath` 或 `pages[0].originalUrl` pathname 动态重算缩略图 URL（升级无需等 TTL/重同步）；`previewUrl` 同 `/thumbs`。R-18 未显式 `includeR18=1`/`X-Include-R18:1` → `403 r18_not_allowed`；不支持作品无上游缩略图 → `404 thumbnail_unavailable`；头像经 `/avatars/<subId>` 代抓 creator icon/avatar（无 avatar → 404 `avatar_not_found`；1MB 上限）。
- **UA / Cookie / 限速（关键差异）**：
  - **Pawchive 模式**：统一使用**可辨识应用 UA** `KEMONO_APP_USER_AGENT`（默认 `LiveWallpaper3-Server/1.0 (self-hosted; +https://github.com/monologconnor/livewallpaper-server)`，可覆盖为带联系方式的更明确 UA；**禁止使用浏览器 UA 伪装**）。API/JSON 请求 `Accept: application/json, text/plain, */*`；图片请求保持 `image/avif,image/webp,image/apng,image/*,*/*;q=0.8`；`Referer` 用 base。**忽略 `KEMONO_COOKIE`、`KEMONO_USER_AGENT`、`KEMONO_UA`**；不向任何 Pawchive 主机发送旧 Kemono Cookie（`authConfigured:false`）。上游重定向/媒体域允许 `pawchive.pw` 及所有子域（`img`、`n1-n4` 等）；保留旧 `kemono.cr/su/party` 域允许列表（均每跳重走代理）。
  - **旧 Kemono 模式**：保持旧行为（`Accept: text/css`、浏览器 UA `KEMONO_USER_AGENT/KEMONO_UA`、可选 `KEMONO_COOKIE` 只发旧域/同源、旧 `cloudflare_blocked`）。
  - **限速**：Pawchive 默认 `KEMONO_MAX_CONCURRENCY=3`（R59 1→3；env 覆盖钳制 ≤5，满足活跃下载 ≤5）、`KEMONO_MIN_INTERVAL_MS=1000`（≤1 请求/秒，不变）；旧 Kemono 默认保持 `2`/`150`；Pixiv 默认并发保留 2（`PIXIV_MAX_CONCURRENCY` 可调 1..8）。所有 API/缩略图/原图/重定向请求均经同一 `PoliteLimiter`（`requestUpstream` 内包住 `httpRequest`，`downloadBinary` 也走该路径）。大帖 like 会按页耗时（如 8 页约 8–12s+，任务仍异步 202 + 客户端轮询正常）；测试/确有需要可用 env 调小/调大。
  - **文件主机 403/429 映射**：Pawchive 文件主机（`n*.pawchive.pw`）对浏览器 UA 返回 403 text/plain（要求合理限速、≤1 req/s、≤5 并发、可辨识 UA）；适配器图片/缩略图 401/403 → `502 upstream_forbidden`（消息含 `文件主机拒绝访问`/HTTP 403/应用 UA/限速提示，**不笼统说 Cloudflare**）；Pawchive API 401/403 → `502 upstream_forbidden`。429 → `429 rate_limited`（消息 `${siteLabel} 限流（429）…`，保 Retry-After 上限/重试语义；文件主机仍映射 `rate_limited`）。旧 Kemono API 401/403 仍保留历史码 `cloudflare_blocked`（兼容旧客户端；含 DDoS-Guard）。代理错误码 `proxy_*` 不变。
- **喜欢=本地落盘**：`POST /api/subscriptions/:id/works/:sourceId/like`、200 alreadySaved / 202 job / 429 队列满等契约不变；下载目录 `roots[0]/works/kemono_<service>_<postId>/`（service 白名单 + 安全 id）；临时 `.tmp-kemono_<service>_<postId>-<jobId>/` 全成功后原子 rename；`work.json` 字段不变（`id:"kemono:<service>:<postId>"`, `source:"kemono"`, `sourceId`, `service`, `postId`, `userId`, `title`, `author`, `authorId`, `sourceUrl`（Pawchive 模式为 pawchive.pw）, `cover`, `pages:[{page,file,originalName,quality:"original"}]`, `tags`（来自 post.tags）, `createTime`, `xRestrict`, `nsfw?`, `state:"local"`, `subscriptionId`, 时间戳）；原图页来自 `pages[].originalUrl`（`server: n*.pawchive.pw`），不写缩略图。完成后 rescan → `/api/export`、`/api/wallpapers` 立即出现普通 `Work`；`/files/<profile>/works/kemono_<service>_<postId>/...` 可取回。删除订阅不删已落盘 Work/preferences。旧缓存/旧订阅/旧 id 兼容；缓存新增内部 `site` 标记（`pawchive|kemono`）：旧版本缓存缺 `site` 或 `site` 不匹配当前站点模式时，首次 `GET works` 或 `/thumbs` 会自动重同步新源（不会把旧 Kemono 145 帖缓存当新源返回）；也可手动 `sync`/`refresh=1`（Pawchive 有更多帖，以真实列表为准）；`_runJob` 详情优先新版路径（完整 post），旧缓存页 URL 若指向旧站则下载随旧站域名/可达性。
- **R58 图包（zip/cbz）保存、去重、安全解压与补齐旧作品**：
  - **规范化**：`normalizePost` 从 file+attachments 收集 `.zip`/`.cbz` 到内部 `archives[]`（name/path/server/originalUrl；公开 DTO 剥离 URL）并保持原顺序；`.rar/.7z/.tar/.gz/.tgz/.bz2/.xz` 记 `unsupportedArchives`（仅名称），不假装能解；纯 rar/7z → `supported:false`、`unsupportedReason:"unsupported_archive"`。直出图片按 URL/path 与同名去重（真实 file 与 attachments[0] 同名同图只留一个；`duplicateDirectCount` 记录次数）。**仅有 zip/cbz 图包无直出图也 `supported:true`**，`pageCount:0`、`thumbUrl/previewUrl:null`（占位「含图包 · 保存后提取图包内图片」，不误导页数；保存/修复后缓存更新为实际页数）；未保存含图包作品 `hasArchives:true/archiveCount/archiveNames`，保存后 `archiveIncluded` 等。
  - **下载/解压管线**（`lib/zip-archive.mjs` + `lib/http-client.mjs`，零 npm 依赖；Node 内置 `zlib` + 自实现 CRC32）：**R61.9 流式落盘/解压**——`downloadToFile` 把图包流式写入 `<works>/.tmp-dl-<dir>-<jobId>/archive-N.zip.part`（不整包入内存），作业内断流自动 Range 续传：校验 `206 Content-Range` 起点/结束/总长，从已完成字节续写；服务器忽略 Range 返回 `200`/`416`/起点不一致时清空 `.part` 安全重下；网络/超时/5xx/429 最多重试 6 次（指数退避）；`401/403/410/404` 映射 `upstream_*`，deferred 由订阅层刷新 temp_url 仅重试一次并沿用同一 `.part` 续传。`extractZipImagesToDir` 顺序读取中央目录、逐条 `256KiB` 读块流式 inflate 到 `.tmp-dl-…/ext-N/`，流式计算 CRC32/SHA-256/magic，不整图/不整包 Buffer。仅支持 ZIP **store(0)/deflate(8)**；拒绝加密（flag bit0/strong）、多卷、ZIP64、未知压缩（`archive_unsupported`）；校验 EOCD/中央目录/本地文件头/边界、条目数 `KEMONO_MAX_ARCHIVE_ENTRIES`、声明解压总大小与逐条实际输出上限 `KEMONO_MAX_ARCHIVE_UNCOMPRESSED_BYTES`、实际大小 + CRC32（损坏/CRC/穿越/非法名 → `archive_invalid`）；拒绝 `..`/绝对路径/盘符/反斜杠穿越；忽略目录、`__MACOSX`、`.` 开头的隐藏文件/目录、`._*`、`Thumbs.db/desktop.ini` 与非图片扩展名；只提取图片扩展名（jpg/jpeg/png/gif/webp/avif/bmp/jfif），再用 magic 嗅探真实类型（伪装非图片 → `archive_invalid`）。下载 zip 大小超 `KEMONO_MAX_ARCHIVE_BYTES` → `archive_too_large`；HTTP/上游错误包装 `archive_download_failed`（带 `causeCode`）；磁盘预检不足/ENOSPC → `disk_full`；大图包超时 `KEMONO_ARCHIVE_TIMEOUT_MS`（默认 30 分钟，env 最大 6 小时）；普通图片/直出原图/修复直出页/`/previews` 超时为 `KEMONO_IMAGE_TIMEOUT_MS`（R58.1 默认 5 分钟，env 上限 30 分钟）。两者均已在 compose 透传。
  - **汇总/排序/去重**：每个 zip 内图片按**自然数字顺序**（`compareArchiveNames`：`(1),(2),…,(10),…,(40)`，不按字典序）；直出图与 zip 图片按内容 **sha256** 去重（同内容/CRC 不重复；zip 内部、多图包间、zip 与直出间都去重）；**zip 内图片在前，直出图若 hash 不在任何 zip 内则按原顺序追加**；最终页数超 `KEMONO_MAX_PAGES`（默认 2000）→ `400 too_many_pages`；任一失败/取消 job failed/canceled 明确错误码，临时目录 `.tmp-<dir>-<jobId>/` 与 `.tmp-dl-<dir>-<jobId>/`（含 `.part`/zip/临时解压目录）清理后才暴露终态，成功时删除临时包/临时解压目录再原子提交，绝不静默只存直出图/不写半成品；公开 works/export/saved-jobs/日志不含 temp_url/签名/originalUrl。
  - **落盘**：`p0..pN-1.<ext>` 按最终顺序（ext 由 magic 决定；`originalName` 来自 zip 内 basename 或直出原文件名；`quality:'original'`）；`work.json` 保留既有 schema 字段，图包作品新增 `archiveIncluded:true`、`archiveCount`、`archivesIncluded:[{name,imageCount}]`、`unsupportedArchives`；临时目录全成功后原子 rename。成功后 `_rescanForSavedWork(job, 最终页数)` 校验索引含 Work 且 `pageCount` 等于最终页数 → `_markSaved(meta.archive)` 更新缓存（`pageCount/archivesIncluded/archiveCount/archiveIncluded=true`）→ `job done`。图包作品 `job.result` 增 `archiveIncluded/archivesIncluded/archiveCount`（修复另有 `repaired:true`）。
  - **补齐旧作品 `force`**：`POST /api/subscriptions/:id/works/:sourceId/like?force=1`（或 body `{force:true}`）；已有合法目录时若无图包/已完整（`work.json.archiveIncluded===true` 且 `archivesIncluded` 覆盖当前全部图包、`pageCount===pages.length>0`、文件名唯一、页数≥图包图片数）→ 200 `alreadySaved` 幂等无操作；已保存且有当前图包但旧 work.json 无 archive 标记/页数不足/有重复 → 入队异步 job（`repair:true`, 202）；新目录完整写入后旧目录先改名隐藏备份 `.bak-<dir>-<jobId>` → 新目录 rename → rescan+缓存更新（失败则回滚旧目录/重扫旧索引）→ 成功后删除备份；下载/解压/校验失败发生在替换前，旧作品文件/缓存/索引不丢；旧 `savedAt/createdAt` 保留并写 `repairedAt/updatedAt`；修复完成后 tasks DTO `repaired:true/pageCount=最终`。同一作品修复中重复 force 返回 `alreadySaving` 同 jobId；不做自动批量修复，单作品用户触发。`works` DTO `needsArchiveRepair` 标记旧已保存未补全作品；旧缓存无 `archiveSchema:2` 首次浏览自动重同步以带入 `archives[]`；重新同步/重启保留 `archiveIncluded`（来自上缓存或磁盘 work.json 经 scanner 透出）。
  - **WebUI**：含图包作品卡片/灯箱显示轻量「含图包」徽标（title 列 archiveNames；archive-only 卡片显示「含图包 · 保存后提取图包内图片」占位，无 ×0 误导；保存后显示实际页数）；保存/修复进度按 `progress.phase` 显示：`archive_download` → 按钮/进度「下载图包中 X.XX MB / Y.YY MB」；`archive_extract` → 「解压图包中…（共 N 页）」；`finalizing` → 「写入图片 done/total」；普通作品仍「下载中 done/total」。已保存且 `needsArchiveRepair` 时卡片与灯箱在已保存状态旁显示「补全图包」按钮 → `like?force=1` 异步轮询（不自动 like 新作品/不播放/不自动关灯箱）；修复完成更新卡片 pageCount、×N、灯箱元信息/页码，主库刷新/全局提示条用「已补全图包：标题 · 查看」（本地还 toast「图包已补全…」），普通新保存仍「已落盘到壁纸库：标题 · 查看」；修复失败保留旧保存状态并本地化显示 archive_too_large/archive_invalid/archive_unsupported/archive_download_failed 等错误、恢复可重试的补全按钮。**限制**：仅 zip/cbz（rar/7z 等不支持）；仅图片扩展名条目（不提取嵌套 zip、不动图/视频）；不生成图包作品的缩略图（archive-only 保存后仍无订阅卡片缩略图，但壁纸库 Work 封面 p0 正常）；R58 起 `/previews` 对已补全图包的作品改为从当前 profile 已落盘 Work 的本地页（根路径包含校验后读文件 + magic 嗅探，R-18 门槛仍先校验）返回，archive-only 或 40 页图包提取页都能在灯箱翻页预览；不生成图包作品订阅卡片缩略图（archive-only 仍占位，壁纸库 Work 封面 p0 正常）；真实 78.8MB zip/40 图由 lead NAS 实测。**R60.1 旧帖兼容**：`file/attachments.preview_only:true` 仅封面预览，不进可下载 pages/archives，仅作缩略图 CDN 来源（`pages[0].thumbnailPath`/`upstreamThumbUrl` 用 preview path）；仅 preview_only 无图包 → `supported:false, unsupportedReason:'preview_only'`。Pawchive 模式下缺 `server/url` 的相对路径附件：真实 pawchive 域默认回退 `https://n2.pawchive.pw/data<path>`（可 `KEMONO_PAWCHIVE_CDN_FALLBACK` 覆盖；显式设置时 mock 也生效，旧 Kemono/fileBase 不变），跟随 302 到新 CDN 路径；重定向不消耗重试次数。含有效 zip/cbz 的作品，直出页 404（`upstream_not_found`）时跳过该预览页并记录 `skippedDirectCount`/`warning:'部分直出预览已失效，已按图包保存完整图片'`（非 404 的 403/超时/网络仍失败；无 archive 的直出 404 仍 `download_failed/upstream_not_found` 不写半成品；archive 损坏/为空仍失败）；最终页=zip 图自然序 + 成功直出的 extras（sha256 去重追加）。
- **WebUI 浏览体验（Pawchive 封面默认可见 + 模糊打底 + 作品详情灯箱 + 当前订阅内搜索）**：订阅卡片封面在 `isR18=false`（Pawchive 默认）时自动加载 `/thumbs` 代理图；容器内 `.sub-thumb-blur` 用同图 `filter: blur(...)` 铺满做模糊打底，前景 `.sub-thumb-fg` 用 `object-fit: contain` 完整显示（竖图不硬裁）；加载中显示 `.sub-thumb-skeleton` 骨架，失败保留「缩略图加载失败」占位；R-18 仍先锁定，点「显示封面」后才请求缩略图（带 `includeR18=1`）。点击可保存且有页的作品卡片/封面打开原生 `<dialog id="dlg-sub-work">` 详情灯箱：大图用 `/previews/<subId>/<sourceId>/<idx>?profile=…[&token=…][&includeR18=1]` 加载原图页（加载中 `.sub-work-loading` 骨架/文字，失败显示错误 + 重试按钮；背景 `.sub-work-blur` 用 `/thumbs` 低清同图模糊打底）；上一页/下一页按钮 + 键盘 ←/→ 翻页，页码指示「n / N」；关闭按钮/Esc/点击遮罩关闭，打开聚焦关闭按钮、Tab/Shift+Tab 焦点困在灯箱内、关闭焦点回到触发封面；显示标题、作者、页数、tags、来源、R-18 徽标、原作品页链接；灯箱内「喜欢该作品」与列表复用同一 `likeWork`/任务轮询/状态机（进度、已喜欢·已落盘、失败重试、待发布「保存中…」等与卡片按钮同步），关闭不自动 like/下载；不支持作品（`supported:false`/无页）不可打开。**当前订阅内搜索**：作品区上方静态搜索框（placeholder「搜索当前订阅的作品（标题/作者/标签）」、`aria-label`、`maxlength=100`、右侧 × 清除按钮、Esc 清空、Enter 立即搜索）；输入 280ms 防抖 → `GET /api/subscriptions/:id/works?page=1&pageSize=24&q=…`；加载保留输入焦点与搜索栏（重绘不会抢焦点）；信息栏显示「找到 N 个作品」/「找到 N 个作品 · 已显示 n / N」，加载更多携带同一 `q`，分页在过滤后计算；无结果空态显示「当前订阅没有匹配“xxx”的作品」+「清除搜索」按钮；失败保留重试（现有 banner）；切换订阅/重置清空 q，刷新/同步保留当前 q 重新查询；搜索结果中的已保存徽标/按钮状态来自服务端保存状态（重新渲染后同步）；搜索过滤后仍可打开灯箱（基于作品自身全部页翻页）；搜索不发除 `GET works` 之外的额外请求（纯服务端缓存过滤；R-18 隐藏/揭示规则不变）。
- **错误码（Kemono/Pawchive 适配器）**：`invalid_target`/`invalid_post_url`/`unsupported_service`/`invalid_work_id`（400）；`creator_not_found`/`work_not_found`（404）；`cloudflare_blocked`（502，**仅旧 Kemono 模式** 401/403；名称沿用兼容，含 DDoS-Guard）；`upstream_forbidden`（502，Pawchive API/文件/缩略图 401/403 或图片 403；旧站图片 403 也映射此码）；`upstream_unreachable`（502，直连/经代理后的连接/DNS 错误）；`upstream_timeout`（504）；`rate_limited`（429，上游 429/Retry-After 重试耗尽，含 Pawchive 文件主机 429）；`upstream_error`（502，5xx 重试耗尽/其他意外状态）；`upstream_bad_response`（502，坏 JSON/解压失败/重定向异常）；`download_too_large`（413）；`invalid_image`（400 下载内容非图片）；`offset_exceeded` 为内部码（不对外）。保存任务错误：`unsupported_work`/`too_many_pages`（400）、`work_dir_conflict`/`no_library_root`/`library_root_missing`/`library_root_not_writable`（409）、`save_queue_full`（429）、`work_not_found`（404）；任务失败 `download_failed`（带 `causeCode`，如 `upstream_not_found`/`upstream_forbidden`/`invalid_image`/`upstream_timeout`/`rate_limited`）或透传 `rate_limited`/`upstream_forbidden`/`cloudflare_blocked`/`upstream_*` 等。
- **真实证据与已知限制**：见主仓 `.artifacts/kemono-real-api-fix.md`（2026-12-23 旧 Kemono 实测：Accept text/css、/profile gzip、无 flags 默认 R-18、stub 详情、分页 400、img.kemono.cr 缩略图、n1 超时）、`.artifacts/pawchive-migration-server.md`（2026-12-24 Pawchive 实测：官方 API/schema、明文 profile、posts `[]` 结束、详情带 creator_id、file.server、img.pawchive.pw WebP 缩略图、浏览器 UA 403/应用 UA 200、限速）及 `.artifacts/pawchive-browse-preview-server.md`（Pawchive 默认 SFW/封面自动显示、`/previews` 原图页代理与缓存、WebUI 模糊打底/灯箱、当前订阅内搜索 `q`；真实 NAS `/previews`/搜索由 lead 实测）。自动化仅对本地 mock（不访问真实站点）；真实 Pawchive 新版本 add/sync/works/thumbnail/like 由用户/lead NAS 实测确认。`inline` 正文内嵌图/视频/动图转码不支持；不保存视频/zip/pdf/psd；`KEMONO_COOKIE` 仅旧站/仅 env；Pawchive `KEMONO_APP_USER_AGENT` 可按需改为带联系方式；发布任务仅内存、重启不恢复；无断点续传；保存队列每 profile 并发 1、跨来源共享；超页数默认 100、帖子上限 500 可调；`sourceId` 仅在该订阅 service 内唯一，跨 service/来源靠复合 `workId` 隔离。

## 全局出网代理（WebUI 设置，R53）

> 用途：NAS/容器的服务端可能无法直连 Kemono/Pixiv；在 **WebUI「设置」→「全局网络代理」** 配置一个出网代理后，所有来源适配器（Kemono / Pixiv）的上游 HTTP 请求统一经代理，所有 Profile 共用；不代理 WebUI 静态文件、本机 `/api`、本地壁纸库读写，其他设备的浏览器不受影响。保存后**立即生效**（后续请求；进行中的请求不追溯），无需重启。

### 支持协议与认证

- **HTTP 代理** `http://host:port`：HTTP 目标走标准 absolute-form GET；HTTPS 目标走 `CONNECT host:port` 隧道 + 目标 TLS（证书校验保持开启）。
- **HTTPS 代理** `https://host:port`：先 TLS 到代理（校验代理证书），再按 HTTP 代理工作（CONNECT 后可在隧道内再 TLS 到目标；支持嵌套 TLS）。
- **SOCKS5** `socks5://host[:port]` / `socks5h://host[:port]`：无认证或用户名/密码认证（RFC 1929；`socks5h://` 归一化为 `socks5`，域名目标一律交给代理远程解析）。端口必填。
- **Basic 认证**：可写在代理 URL 内（`http://user:pass@host:port`，特殊字符用 URL 编码，如 `@`→`%40`、`:`→`%3A`）或单独字段 `username` / `password`；密码留空/缺省=保持已存，`clearPassword:true` 或 `username:""` 清除；清空用户名同时清除密码。
- **noProxy**（可选）：逗号/空白分隔；支持 `*`、`127.*`、`.internal`、域名后缀、IP、IPv4 CIDR、`host:port`、`<local>`。默认不隐式绕过 localhost/内网（是否绕过完全由配置决定；env fallback 时使用 `NO_PROXY`）。
- **env fallback（已实现）**：仅当 `DATA_DIR/network-settings.json` 不存在时，服务端启动读取 `HTTPS_PROXY`（优先）→ `HTTP_PROXY` → `ALL_PROXY`（小写兼容）作为代理、`NO_PROXY` 作为直连名单；`NETWORK_PROXY_ENV_FALLBACK=0` 可关闭。**在 WebUI 保存过任意代理设置后（包括停用 `enabled:false`）以文件为准，不再使用环境变量**。建议生产直接用 WebUI 配置。
- **安全/存储**：配置持久化到 `DATA_DIR/network-settings.json`（**权限 0600**，含代理密码；不写入任何 profile JSON/订阅缓存/播放列表，不进 git，不进镜像，不写入日志）。API/WebUI 只返回 `hasPassword`/`passwordSet` 与掩码 `proxyUrlMasked`（如 `http://user:***@host:port`，无密码时无 `***`）；错误消息不包含密码、`Proxy-Authorization`、含凭据 URL 或堆栈。
- **哪些请求会走代理**：`lib/http-client.mjs` 的 `httpRequest` 被 Pixiv/Kemono 适配器所有出站 GET 使用（用户/创作者资料、作品/帖子列表/详情、缩略图/头像代理、图片/视频等资源下载）；代理重定向在适配器内手动处理，每次重定向请求重新读取代理设置并再次走代理（同一主机/允许的 Pawchive 域 pawchive.pw 子域或旧 Kemono 域；跨站重定向仍按原策略拒绝）。WebUI/本地 API/本地库不经过代理。
- **实现**：零 npm 依赖；`node:http`/`node:https`/`node:tls`/`node:net`；不跟随重定向、响应体完整缓冲并受 `maxBytes` + 总超时约束；请求结束销毁 socket（无连接池）；保留原有超时/重试/429 Retry-After/限速/并发语义（代理配置类错误**不重试**，快速失败）。

### API 契约（`/api/network-settings`）

统一挂载在 `/api` 下：`AUTH_TOKEN` 开启时与其它 `/api` 一样需要 `Authorization: Bearer <token>`；**不需要 profile**（`X-Profile` 被忽略，非法值也不影响）。

- `GET /api/network-settings` → 200（示例）：

```json
{ "schema": 1, "enabled": true, "scheme": "http", "host": "192.168.1.10", "port": 7890,
  "username": "user", "hasPassword": true, "passwordSet": true, "noProxy": "localhost,127.0.0.1",
  "proxyUrlMasked": "http://user:***@192.168.1.10:7890", "configured": true,
  "updatedAt": "2026-12-23T11:00:00.000Z", "source": "file" }
```

  - 未配置：`enabled:false, configured:false, scheme:"http", host:"", port:null, username:"", hasPassword:false, passwordSet:false, noProxy:"", proxyUrlMasked:"", updatedAt:null, source:"default"`；`source` 可为 `default|env|file|invalid`。
  - **绝不返回** `password` 明文或完整含密码 URL。`hasPassword` 与 `passwordSet` 同值（兼容别名）。
- `PUT /api/network-settings`：接受两种形式（可混合；未给字段保持已存）：
  - `{ "enabled": true, "proxyUrl": "http://user:p%40ss@192.168.1.10:7890", "noProxy"?: "..." }`
  - `{ "enabled": true, "scheme": "http|https|socks5", "host": "192.168.1.10", "port": 7890, "username"?: "...", "password"?: "...", "clearPassword"?: true, "noProxy"?: "..." }`
  - 校验：协议仅 `http/https/socks5`（`socks5h` 归一为 `socks5`）；端口 `1–65535` 且 URL 形式必须带端口；URL 不允许路径/查询/片段；非法输入 → `400 invalid_proxy`（中文消息，不回显含密码 URL）；`enabled` 非布尔 → `400 invalid_enabled`；启用时必须配置 host+port。保存成功 200 返回同 GET 的安全视图；立即生效。`PUT {enabled:false}` 停用并保留已存地址/密码（便于以后重新启用）。未实现 `DELETE`（用 `PUT enabled=false` 停用；要彻底清除可 `enabled:false` + `clearPassword:true` + `username:""`/清空地址）。
  - 密码合并规则：`password` 缺省或空字符串=保持已存；`clearPassword:true` 或 `username:""` 清除；用 `proxyUrl` 换到新地址/新账号且 URL 未含密码时旧密码不跟随；只回填 `scheme://host:port`（不含凭据）时同一代理保留已存用户名/密码，后续独立字段可覆盖。
- `POST /api/network-settings/test`：请求体可空/`{}`（测试当前保存的代理）或带与 PUT 相同的草稿字段（如 `{enabled:true, proxyUrl,...}`、`{enabled:true, password:"..."}`；**不保存**）。返回 HTTP 200：
  - 成功：`{ "ok": true, "viaProxy": true, "ms": 123 }`
  - 代理未启用：`{ "ok": false, "viaProxy": false, "ms": 0, "errorCode": "proxy_disabled", "error": "未启用代理" }`
  - 失败：`{ "ok": false, "viaProxy": true, "ms": 456, "errorCode": "proxy_auth_failed|proxy_unreachable|proxy_timeout|proxy_bad_response|upstream_unreachable|upstream_timeout", "error": "中文说明" }`
  - 默认探测目标 `www.kemono.cr:443`（可用 `PROXY_TEST_TARGET` 覆盖，mock 测试用本地 target；`PROXY_TEST_TIMEOUT_MS` 默认 9000，500–30000）：经代理做 CONNECT 或 SOCKS5 握手；目标端口 443 时再完成目标 TLS 握手（证书校验开启）后立即断开，不发送 HTTP 请求、不读取上游内容。草稿本身非法仍返回 400 标准错误（`invalid_proxy` 等）。

### 出站错误码（新增/最终；客户端需映射）

- **代理阶段**（`httpRequest` 直接抛 `HttpError`，适配器原样透传；不重试、不混入上游文案）：
  - `proxy_unreachable`（502）：无法连接代理服务器（拒绝连接/DNS 失败/连接重置/代理 HTTPS TLS 握手失败等）。消息：`无法连接代理服务器（请检查代理地址/端口/认证）：<安全原因，如 连接被拒绝（ECONNREFUSED）>`。
  - `proxy_auth_failed`（502）：HTTP 代理 CONNECT/absolute-form 返回 407，或 SOCKS5 认证失败/无可用认证方式。消息：`代理认证失败（请检查代理用户名/密码）`（或 SOCKS5 不接受的变体）。
  - `proxy_timeout`（504）：连接/握手代理超时（含代理阶段超时）。消息：`连接代理服务器超时（<ms>ms）`。
  - `proxy_bad_response`（502）：代理返回无法识别/非 200 的 CONNECT 响应、SOCKS5 错误码/不支持的认证/地址类型/命令、或重定向/握手异常；消息如 `代理服务器无法连接目标站点（HTTP 502）`、`代理服务器拒绝建立隧道（HTTP 403）`、`代理服务器返回 SOCKS5 错误（...）`。**不是** `cloudflare_blocked`。
- **直连/隧道建立后的目标失败**：保持原适配器映射——Pixiv：`upstream_timeout`(504)/`upstream_error`(502)；Kemono：`upstream_timeout`(504)/`upstream_unreachable`(502，消息 `无法连接 Kemono 上游：…` 或 `连接上游失败：…` 经代理隧道后目标失败时安全原因)；`upstream_error/upstream_bad_response/cloudflare_blocked` 等不变。
- 保存任务 `job.error.code` 也透传上述代理码（`_mapJobError` 已加入）；`lastError.code` 同步记录；不产生原始异常堆栈/密码/含凭据 URL。
- WebUI 订阅文案已加 `proxy_unreachable`/`proxy_auth_failed`/`proxy_timeout`/`proxy_bad_response`/`proxy_disabled`，并更新 `upstream_unreachable` 提示引导检查「设置 → 全局网络代理」；真实客户端（WPF R53）需按客户端自己的 l10n 映射这些新码（服务端消息已中文说明）。

### WebUI 使用（「设置」对话框内）

1. 顶栏点「设置」→ 滚动到 **「全局网络代理 · 全局 · 所有 Profile 共用」**（与服务器名称/roots 在同一设置对话框；顶部保存仍只保存服务器/Profile 设置，代理用区内「保存代理」独立保存）。
2. 勾选「启用出网代理」；填代理地址（如 `http://192.168.1.10:7890`；支持 `https://`、`socks5://`，可带 URL 编码凭据）；用户名/密码可单独填（`input type=password`，**不回显已存密码**；占位 `已保存（留空保持不变）`；有已存密码时显示「清除已保存的密码」选项）。可选填 noProxy（如 `localhost,127.0.0.1,.internal`）。
3. 「测试连接」：发送当前表单草稿（不保存）到 `/api/network-settings/test`，显示成功/失败原因+耗时+错误码；不显示密码。`Enter` 在地址输入框触发测试而非关闭对话框。
4. 「保存代理」：保存并立即生效；显示成功/失败结果、当前保存的掩码地址与启用状态；`loading` 时两按钮禁用；所有控件有 label、`aria-describedby`、结果区 `role=status aria-live=polite`；对话框可滚动、窄屏单列；沿用暗色 token/焦点样式，无新增依赖/构建步骤。
5. 说明：只代理 NAS 服务端对 Kemono/Pawchive/Pixiv 的请求；其他设备浏览器不受影响；Pawchive 公开 API 不需要 Cookie，旧 Kemono 若返回 Cloudflare/DDoS-Guard 拦截可能还需配置 `KEMONO_COOKIE` + 与浏览器一致的 UA（代理不是绕拦截的替代品）。
6. 订阅页错误提示已增加代理引导文案（`无法连接来源站点…或到「设置 → 全局网络代理」检查代理设置` 等）。

### 已知限制（代理）

- 不代理 WebUI/本地 API/本地文件；不支持 SOCKS4/HTTP 认证之外的 Negotiate/NTLM 等（仅 Basic）；HTTPS 代理需有效且受信任的代理证书（不支持跳过校验）；目标 TLS 证书校验保持开启（mock 测试用自签测试 CA 仅通过 `NODE_EXTRA_CA_CERTS` 注入测试进程）。
- 每个上游请求新建隧道/连接（无连接池），高延迟代理下性能可能低于直连；保存/加载大批量图片仍受每 Profile 并发 1 与来源限速约束。
- 当前进行中的请求不追溯新设置；保存后后续请求立即生效。
- 真实 NAS 上的代理地址/类型/认证/目标 Kemono 连通性由用户实测；自动化仅对本地 mock 代理/上游（HTTP 代理 CONNECT+TLS、HTTPS 代理、SOCKS5 带认证、错误密码/端口/超时/停用/noProxy/重启持久化）验证。真实站点若仍返回 `cloudflare_blocked` 属上游访问策略，需合法 Cookie/其它网络方案，不是代理层错误。

## 作品（Work）

一个作品 = 一个壁纸项（多页）：

- 目录：`<壁纸库>/.../works/<source>_<id>/`（如 `sanity/works/pixiv_141121439/`），内含 `work.json` + 页面文件 `p<页码>.<ext>`；
- `work.json`（schema 1）：`id`（`<source>:<id>`）、`source`、`sourceId`、`title`、`author`、`authorId`、`sourceUrl`、`cover`、`pageCount`、`pages[].file`、`missingPages`…
- API：`/api/wallpapers?type=Work`；`/api/wallpapers/:id` 返回 `pages`；`/api/export` 含 Work；作品目录内的页面不单独列为壁纸；
- WebUI：作品卡片显示封面 + `×N` 页数角标 + 「作品」徽标，点击打开作品画廊（全部页面缩略图）；
- 作品可作为播放列表成员（播放列表 items 存 work id，`expand=items` 展开为含 pages 的 Work）。

## WebUI

- 顶栏：搜索（防抖 + 回车）、类型筛选、壁纸库筛选、重新扫描、设置、播放列表、**订阅**（多来源订阅页）。**设置**对话框含全局出网代理区（保存/测试/清除密码，见「全局出网代理」章节）。
- 壁纸网格：懒加载缩略图；缩略图用「底层模糊 + 上层 contain」两层（图片与视频封面共用），
  竖图/宽图不会被裁切；视频有封面时显示封面，否则显示播放占位；点卡片开灯箱或 `<video>` 播放。
- 多选：卡片右上角复选框，底部浮出操作条，可加入已有播放列表或「新建并加入」。
- 播放列表：新建、重命名、删除、成员上移/下移/移除、播放时长（`mm:ss`）与随机播放开关。
- 订阅页（多来源）：输入 Pixiv 用户 ID/主页链接或 Kemono 创作者链接/`service:userId`（自动识别来源，输入下方显示「Pixiv」或「Kemono · Patreon」识别徽标；可选备注）添加订阅；服务端无法识别/帖子链接/不支持 service 会就地提示。左侧订阅列表（来源徽标、头像、显示名/备注、来源副标题、启用开关/删除确认/最近同步或错误）；右侧作品网格（来源徽标、缩略图、×N 页数、R-18 标记与默认锁定封面「显示封面」、作者/标签、喜欢按钮状态：喜欢该作品 → 保存中/下载中进度 → ✓ 已喜欢·已落盘 / 重试保存）；不支持保存的 Kemono 帖子（纯视频/非图片附件/空帖/超页数）显示中性占位与原因、按钮禁用且不请求封面/不 POST；「隐藏 R-18」「刷新作品」「加载更多」；保存成功后壁纸库数据/计数自动刷新（合并并发保存、串行 wallpapers→health、失败保留旧数据+自动重试 2 次+重试条+dirty 补刷；切回壁纸页/窗口回前台也会补刷），并在全局显示非模态保存提示条（`已落盘到壁纸库：标题 · 查看` / `已落盘 N 个作品 · 查看`，12s 自动/× 手动关闭、role=status/aria-live=polite、不抢焦点）。点「查看」切到壁纸页并定位含该 Work 的页（优先保留当前搜索/类型/root 筛选翻页；被筛掉时清空搜索/类型/root；仍找不到则强制扫描一次），高亮、滚入视口并聚焦；不自动播放/不自动关灯箱。R-18 封面默认不加载，揭示才请求；缩略图/头像只走服务端代理。
- **R61.10 WebUI 手机减负 + 订阅按站点筛选**（仅 `public/{index.html,style.css,subscriptions.js}`，不改 API/依赖）：≤640px 顶栏非 sticky、品牌行 + 单行可横向滚动的操作区（页面无横向溢出、触控高度 ≥36px）；订阅页手机端单面板（初始仅列表 + 站点筛选；点选订阅进入作品面板，顶部「切换订阅」返回；`.sub-ul` 限高 40vh 内部滚动，937 条不铺满文档）；「站点」下拉由 `/api/subscriptions` 返回的 `items` 动态生成（全部站点 + 实际出现的 `source`/`service`，如 Pixiv、Kemono · Patreon、Kemono · Fanbox），按 `source+service` 过滤、计数 `可见/总数 个订阅`、无匹配显示空态；刷新作品/启停订阅后筛选保持，切换 Profile 重置并重建选项；当前选中被筛掉时自动选首个可见项；桌面 ≥981px 仍为 300px 侧栏 + 作品双栏。自测证据 `.artifacts/r61.10/`（手机/桌面 CDP 28/28 + 既有 WebUI 回归 24/24，截图 `shots/`）。
- 全部操作走 API，成功后只刷新对应区域，不整页刷新。
- **R56 保存后主库刷新（修复“喜欢落盘后回主页看不到新作品，要手动 F5”）**：现有 like（卡片/灯箱/job done）成功即调用 `notifyLibrarySaved` 聚合提示 + `requestLibraryRefresh` 合并管理器。`loadWallpapers`/`loadHealth` 各带请求 token，只接受最后一次/当前 Profile 响应；刷新串行 `wallpapers → health`，失败不覆盖旧数据/旧计数，自动重试 2 次（350ms、900ms）后显示页头下方的非模态「壁纸库刷新失败，点击重试」条（`#library-refresh-status`，role=status）；窗口 `focus`/`visibilitychange=visible` 与切回壁纸页时若 `libraryRefresh.dirty` 则自动补刷；并发多次保存/刷新只合并为一轮 in-flight + 最多一轮 pending 补跑；切换 Profile 取消旧 token/定时器/提示/高亮。新 Work 排序不变（服务端按 relPath；默认 60/页时可能在后页）：若已在当前筛选+当前页则直接可见；不在则由提示条「查看」定位。服务端 `_runJob` 落盘后调用 `_rescanForSavedWork`（重扫最多 2 次并确认索引含 `job.workId` 才 `_markSaved` + `status=done`；已有目录 alreadySaved 路径同样确认；失败则 job failed `download_failed`/`causeCode:'index_refresh_failed'`，文件保留可重试，避免 done 后 export/wallpapers 缺新 Work）。自动化覆盖见 `.artifacts/r56-saved-refresh/r56-webui.log`（35/35）与修复前复现 `repro-3513e62.log`；真实 NAS/QA14 由 lead 安排验证。

## 安全说明

- 局域网默认无鉴权，**等同把壁纸库文件暴露给同网段所有人**（能访问端口即可看/下载壁纸文件、改配置与播放列表）。
- 要放到公网/不可信网络：不要直接映射 8686。优先 VPN/Tailscale；否则必须套 HTTPS 反向代理（Caddy/Nginx）并限制来源。
  设置 `AUTH_TOKEN` 可以保护 `/api`、`/files`、`/covers`，但**当前 Windows 客户端不发送 token，启用后会 401**（仅浏览器/WebUI 可用）；
  客户端 token 支持是后续项，可信局域网直连客户端时可保持 `AUTH_TOKEN` 为空并用防火墙/VLAN 隔离。
- WebUI 的 token 存于浏览器 `localStorage`；媒体 URL 用 `?token=`，注意访问日志/浏览器历史，务必 HTTPS 且限制日志权限。
- `/files/*` 的双重防护：先按段拒绝 `..`、编码过的 `/`、空段，再 `path.resolve` + `realpath`
  校验最终路径仍在 root 内（含符号链接逃逸）。
- Pixiv 凭证只存服务端 env/`DATA_DIR/pixiv-credentials.json`（建议 `0600`）；API 不返回 Cookie/上游图片 URL，日志不打印凭证；`/thumbs`、`/avatars` 仅代抓并缓存图片，R-18 需显式参数。Pixiv 抓取由服务端发起（需出网），浏览器/客户端不直连 Pixiv。
- 全局代理密码只存服务端 `DATA_DIR/network-settings.json`（0600）或 env fallback；API/WebUI 只返回掩码与 `hasPassword`；日志/错误不输出密码或 `Proxy-Authorization`；代理凭据不写 profile JSON/缓存/镜像。详见「全局出网代理」章节。
- 请求体上限 1MB（超出 413）；未知路由与未知 API 一律 404 JSON。
- WebUI 静态资源（`/`、`/app.js`、`/style.css`）不鉴权，页面本身不含壁纸数据；
  数据请求由 `app.js` 从 `localStorage` 读 token 后带 Bearer 头。

## 自测（curl）

```bash
node server.mjs &
curl -s localhost:8686/api/health
curl -s -X PUT localhost:8686/api/config -H 'content-type: application/json' \
  -d '{"roots":[{"id":"default","label":"test","path":"/path/to/wallpapers"}]}'
curl -s -X POST localhost:8686/api/scan
curl -s 'localhost:8686/api/wallpapers?page=1&size=5'
curl -s 'localhost:8686/api/wallpapers?type=Video&size=3'            # 看 cover 字段
curl -s -o /dev/null -w '%{http_code}\n' localhost:8686/covers/<id>   # 期望 200
curl -s -o /dev/null -w '%{http_code}\n' localhost:8686/covers/..%2f..%2fetc%2fpasswd  # 期望 404
curl -s -X POST localhost:8686/api/playlists -H 'content-type: application/json' -d '{"name":"测试列表"}'
curl -s localhost:8686/api/playlists/<id>?expand=items
curl -s localhost:8686/api/export | head -c 400
curl -s -o /dev/null -w '%{http_code}\n' 'localhost:8686/files/default/..%2f..%2fetc%2fpasswd'  # 期望 403
curl -s -o /dev/null -w '%{http_code}\n' localhost:8686/                                      # 期望 200
```

## 已知限制 / 未做项（v1 范围外）

- **视频封面首次生成有延迟**：串行队列生成，277 个视频在本机约 1 分钟；生成前接口 `cover` 为 `null`。
- **封面不随文件内容更新**：封面按壁纸 id 缓存，替换同路径文件后需要删 `data/profiles/<profileId>/covers/<id>.jpg` 再重扫。
- **不做认证体系与多用户**：只有可选共享 `AUTH_TOKEN`；当前 Windows 客户端不发送 token，启用后客户端 401（详见部署要点）。
- **视频时长未采集**：需要 ffprobe，v1 只显示扩展名徽标（设计里写的是「时长占位」）。
- **壁纸索引不落盘**：进程重启后靠启动扫描重建（几千文件约 1 秒内）。
- **播放列表不校验成员存在性**：允许先加后扫描；`expand=items` 会跳过失效成员。
- **无 HTTPS、无 CORS**：客户端是 WPF（非浏览器），WebUI 同源，v1 不涉及。
- **订阅 MVP 限制**：已支持 `pixiv`、`kemono` 两个来源；RSS/RSSHub 本轮不做（以后仅作为可选 `rss` 适配器：只最新条目、无全量历史/关注同步）。Pixiv 仅按数字用户 ID/主页 URL 订阅（不按用户名搜索）；Kemono 仅按创作者主页 URL/`service:userId`/（显式 source 时）数字 ID 订阅（不搜索、不按帖子 URL 订阅）；只读公开接口/非官方站点 API（可能变更/限流/需登录或 Cookie）；不保存 Pixiv ugoira、不保存 Kemono 视频/非图片附件/正文内嵌图、不做站内 like/收藏、不做批量/取消下载、不做定时自动同步（仅手动 sync 与缓存 TTL 惰性刷新）；保存任务在内存中、重启不恢复未完成任务；跨来源/跨 service 通过 `workId` 复合 key 隔离（Pixiv `pixiv:<id>`、Kemono `kemono:<service>:<postId>`），不会互相覆盖；无断点续传；Pixiv 原图→regular 回退仅针对 403/404/410。自动化测试仅针对本地 mock（mock Pixiv / mock Kemono），未访问真实 Pixiv/Kemono/真实登录/真实 NAS；真实 Kemono 的字段、Cloudflare、Cookie、文件域重定向需用户实测。
- Windows 客户端与设计文档见主仓库：https://github.com/GiantappMan/livewallpaper
- **代理 MVP 限制**：见「全局出网代理 → 已知限制」；无连接池、仅 Basic 代理认证、未实现 DELETE（用 PUT enabled=false）；真实代理/Kemono 连通性需用户 NAS 实测；`proxy_unreachable`/`proxy_auth_failed`/`proxy_timeout`/`proxy_bad_response` 为新增错误码，客户端（WPF）需映射文案。

## R61.2 Pixiv 账号层（OAuth PKCE / 关注=订阅 / 收藏同步 / 我的收藏）

- 仅服务端、每 Profile 隔离；不访问真实账号测试可用 `PIXIV_BASE_URL`/`PIXIV_APP_API_BASE_URL`/`PIXIV_WEB_LOGIN_URL`/`PIXIV_OAUTH_TOKEN_URL` 指向 mock；旧 Cookie（`PIXIV_COOKIE`/凭证文件）继续用于公开/旧 AJAX 浏览，但关注/收藏写操作必须 OAuth。
- 认证：`GET /api/sources/pixiv/auth/status`、`POST /api/sources/pixiv/auth/login/start`（PKCE S256，state/verifier 服务端按 profile 暂存一次性 10min；返回 loginUrl/state/expiresInSeconds）、`POST /api/sources/pixiv/auth/exchange`（`{state,code}` 或 `{state,codeOrUrl}`；错误 `pixiv_login_expired`/`pixiv_login_state_invalid`/`pixiv_auth_failed`）、`POST /api/sources/pixiv/auth/token`（`{refreshToken}` fallback）、`POST /api/sources/pixiv/auth/logout`。Token 仅存 `<profileDir>/pixiv-auth.json`（0600），自动 refresh 单飞，失败 `needsRelogin` + 401 `auth_required`；API/日志/export/saved-jobs 均不含 token。
- 元数据：`GET /api/sources.adapters[]` 保留旧字段并增 `displayName`（Pixiv / Pawchive）、`order`（1/2）、`ready`、`capabilities:{following,bookmarks,recommendations,save,queue,auth:{login,cookieFallback,requiresAuth,...}}` 与旧标签数组 `capabilityTags`（原 `capabilities` 字符串数组升级为对象；旧测试已同步）。
- 关注：`GET /api/sources/pixiv/following?refresh=1`（公开+私密分页合并、TTL 300000、每项 userId/name/avatarUrl/visibility/subscribed/subscriptionId/subscriptionEnabled/followState/lastSyncAt，错误带 `error` 或 401 auth_required）；`POST .../following/import {userIds?|all?}`（只导入选中；首次成功后 `firstImportDone=true`）；`POST .../following/sync`（新关注且 followSync+firstImportDone→自动建订阅；不在 following 的已有订阅→enabled:false/followState:unfollowed，保留文件/缓存）；`POST .../users/:userId/follow`、`/unfollow`（App 写失败不误改订阅；幂等；取关不删本地壁纸）。`GET/PUT /api/sources/pixiv/settings`：`{followSync,followVisibility,bookmarkVisibility,syncBookmarks,firstImportDone}`（默认 true/private/private/true）。
- 收藏：`GET /api/sources/pixiv/bookmarks?refresh=1&page=&size=&cursor=`（公开+私密 illust/manga 合并按 illustId 去重；缓存 TTL；返回 items/total/page/size/nextCursor/hasMore/lastSyncAt/virtualSubscriptionId；项含 illustId/title/author/authorId/pageCount/illustType/isR18/thumbUrl/bookmarked/visibility/bookmarkedAt/saved/isBookmarked/favoriteSync/virtualSubscriptionId）；`GET /api/sources/pixiv/bookmarks/illusts/:id/thumb[?includeR18=1&profile=]` 二进制代理缓存（R18 无 includeR18→403）；`POST /api/sources/pixiv/bookmarks/:illustId/save` → 隐藏虚拟收藏订阅（不出现在 `/api/subscriptions` 列表）复用现有 like/job/queue/rescan/持久化，返回同 like（202 job；`virtual:true`、`subscriptionId`=virtual id）；取消用 `DELETE /api/subscriptions/<virtualId>/works/<illustId>/save`。
- 喜欢↔收藏同步：保存成功本地 done 后异步 `POST /v2/illust/bookmark/add`（restrict=settings.bookmarkVisibility）；settings.syncBookmarks=false→`favoriteSync.state='skipped'`；失败不撤销本地/不阻塞 done，works DTO 增 `isBookmarked:boolean|null`、`favoriteSync:{state:'synced'|'pending'|'failed'|'skipped'|'local_only'|'removed',action:'add'|'delete',visibility,updatedAt,error?}`、`favoriteSyncError?`；有限后台指数重试（`PIXIV_FAVORITE_RETRY_DELAYS_MS` 默认 3000,15000）耗尽→failed；`POST /api/sources/pixiv/favorite-sync/retry {illustId?}` 手动重试。取消喜欢清除 `DELETE /api/subscriptions/:id/works/:sourceId/save` 与主库 `DELETE /api/wallpapers/:id`、`POST /api/wallpapers/batch-delete` 支持 `keepBookmark`（query/body，默认 false=同时取消 Pixiv 收藏）；返回 `favoriteSync`/`keptBookmark`；取消失败本地仍成功、状态 failed/pending 可重试；`keepBookmark=1` 保留远程收藏返回 skipped/keptBookmark:true。收藏列表刷新对账：站内取消收藏→本地已保存保留，DTO `isBookmarked:false`/`favoriteSync.state='local_only'`。
- App 写入端点采用第三方 Pixiv Android App 公开形态：`POST /v1/user/follow/add`（user_id,target_user_id,restrict）、`POST /v1/user/follow/delete`（user_id,target_user_id）、`POST /v2/illust/bookmark/add`（illust_id,restrict）、`POST /v2/illust/bookmark/delete`（illust_id）；读取 `/v1/user/following?user_id&restrict&offset&limit`、`/v1/user/bookmarks/{illust,manga}`。`http-client` 新增 `method/body` 支持（GET 不变）。所有 App 请求经统一代理/超时/独立礼貌限速（`PIXIV_APP_MIN_INTERVAL_MS=120`），不打印 token。真实 OAuth 登录/实际 App API 响应由用户/lead 实测（本地仅 mock）。

### R61.2a follow 同步语义 hotfix
- `GET /api/sources/pixiv/following` 只读（可 `refresh=1` 拉最新，但绝不自动创建/启用/停用订阅）；对账只在 `POST /api/sources/pixiv/following/sync`。
- 每 Profile `pixiv-follow-state.json`：`{baselineInitialized,knownFollowingIds,managedTargets}`。`import` 首次把当前全部 following 设为 known 基线，仅选中项入 managed；未选的历史关注永不因 followSync 自动订阅。`sync` 只对 `current - known` 的新关注在 followSync=true 时建订阅并纳管；关闭时只记入 known、之后打开也不补。`managedTargets` 中已不在 following 的停用（保留文件/缓存）；重新关注恢复启用。手工订阅（不在 managed）不被 sync 启停；显式 `followUser/unfollowUser` 会纳管/停用并更新 known/managed（手动取关后可再次关注自动恢复）。truncated 保守不改；旧状态缺失+firstImportDone=true 以当前 following 作为 known、managed 为空迁移（不自动新增/不停用）；状态损坏按保守空状态处理并备份。

### R61.3 my-bookmarks local-only merge (QA20 F-03)
- `GET /api/sources/pixiv/bookmarks` now merges locally saved Pixiv Works that are absent from the current remote bookmarks (public+private merged) as `localOnly:true` entries appended after bookmark entries (stable savedAt desc, illustId asc). Existing bookmark items unchanged except additive `localOnly:false`; response adds `bookmarkedCount`, `localOnlyCount`, `total` now covers merged list; `page`/`size`/`cursor`/`nextCursor`/`hasMore` paginate merged list. Local-only entry fields include `illustId,title,author,authorId,pageCount,illustType,isR18,tags,bookmarked:false,visibility:null,bookmarkedAt:null,localOnly:true,saved:true,inLibrary:true,isBookmarked:false,favoriteSync:{state:'local_only',...},thumbUrl,...`. `favoriteSync` failed(add) saved works still list as localOnly but keep `failed` state for retry.
- Refresh reconciliation: remote bookmarked items clear stale local_only/removed/skipped states back to synced (except pending/failed delete retry states); locally saved but remote-absent works get favoriteSync `local_only` (preserving failed add retry / pending delete). This also covers syncBookmarks=false saved works (prev `skipped` → `local_only`) and older saved works without fav map; works DTO and bookmarks page show same local_only state. If refresh fails/truncated, only already-known local_only items are merged (no new inference). Local delete/cancel-like removes work from library so it disappears from collection unless remote bookmark remains; re-bookmarking externally restores bookmark item on refresh (state back to synced).
- `GET /api/sources/pixiv/bookmarks/illusts/:id/thumb` falls back to the local saved Work cover (work.json/cover via profile root) when no remote bookmark/thumbnail exists, with R18 gate (`includeR18=1`) applied before cache/local read; R18 local-only thumb URLs include `includeR18=1`; no upstream image request/token exposure.

## R61.4 Pixiv 登录统一到服务端托管页（系统默认浏览器 OAuth；取代客户端内嵌 WebView2 登录窗）

- 登录页：`GET /pixiv-login.html?profile=<activeProfile>&lang=zh|en`（静态 `public/pixiv-login.html` + `public/pixiv-login.js` + `public/pixiv-login.css`；`server.mjs` STATIC_WHITELIST 放行，`Cache-Control: no-cache`，无外链资源；手机/桌面浏览器均可）。WPF 只需用系统默认浏览器打开 `<remoteBase>/pixiv-login.html?profile=<activeProfile>` 并轮询 `GET /api/sources/pixiv/auth/status`（X-Profile 当前 profile 或 query profile），不再弹内嵌登录窗。
- 页面参数/Profile：`profile` 缺省 `default`；页面客户端先按 `^(default|pr_[0-9a-f]{8})$` 校验，非法参数直接显示本地化错误且不发 API；合法时所有 `/api/sources/pixiv/auth/{status,login/start,exchange,logout}` 请求都带 `X-Profile: <profile>`（服务端仍做白名单/存在性校验）；绝不从 URL 自动切到其它 profile。`lang` 支持 `zh`/`en`，缺省按浏览器语言；页面顶部可切换语言。
- 交互：先 `GET auth/status`——OAuth 已登录直接显示头像/账号名/`@userId`/OAuth(PKCE)/token 过期时间 + 退出登录；未登录或仅旧 Cookie 时显示两步：①「打开 Pixiv 登录页」→ `POST auth/login/start`（body `{}`，返回 `loginUrl/state`）→ 尝试 `window.open(loginUrl,'_blank','noopener,noreferrer')` 并在页面保留可点击 fallback 链接/复制链接；②粘贴完整回调 URL 或裸 code →「完成登录」`POST auth/exchange` body `{state: code}`（页面把内存 state + 粘贴的 `codeOrUrl` 交给服务端；完整 URL 的 code/state 解析由现有服务端 exchange 完成）。成功后显示账号与成功提示，清空粘贴框/state；「退出登录」→ `POST auth/logout`（body `{}`）→ 回到未登录步骤；错误显示本地化（`pixiv_login_expired`/`pixiv_login_state_invalid`/`pixiv_auth_failed`/`auth_required`/网络/限流/profile 等），state 被消费后提供「重新发起登录」；过期/失败后可重新发起并恢复。仅旧 Cookie 登录态（authMethod='cookie'）时提示其仅公开浏览、仍可走 OAuth 登录；退出只清 OAuth。按钮 loading/disabled、键盘/Enter、aria-live/role=alert、移动端 390px 无横向溢出（input/textarea 16px、按钮≥44px）。
- 安全：`state` 仅在页面 JS 内存（不写 URL/localStorage/sessionStorage/cookie/DOM 属性）；OAuth code 只在粘贴框提交同源服务端，成功后清空；页面从不接触/显示/打印 token/refresh/cookie（auth/status 只返回安全账号字段）；JS 无 innerHTML/outerHTML/document.write/console 调用，账号/错误文本全部 textContent/createElement；服务端 token 仍只写每 Profile `pixiv-auth.json`（0600）。若 NAS 设置了 `AUTH_TOKEN`：登录页请求 401 `unauthorized` 时显示密码型“NAS 访问令牌”输入（仅页面内存，不写 URL/存储，成功后清空），输入错误令牌显示本地化错误；不读取/写入 WebUI localStorage。
- WebUI 入口：`public/index.html` 顶栏新增 `#pixiv-login-entry`（`<a class="btn pixiv-login-link" target="_blank" rel="noopener noreferrer">Pixiv 登录</a>`，旧关键 id/button/text/脚本不改）；`public/pixiv-entry.js`（独立脚本，不改 `app.js`/`subscriptions.js`）按当前 Profile（优先 `localStorage['lw.profile']`（现有 WebUI 真源），回退 `#profile-select`/default）设置 `href=/pixiv-login.html?profile=<encoded>`；轻量 GET `auth/status`（带 X-Profile，读取现有 `nas-token` 只用于 Authorization 头）成功且 OAuth 已登录时文字变「Pixiv 账号」并高亮，否则保持「Pixiv 登录」；失败静默不阻塞旧 UI；点击时同步 href，focus/visibility/10s 轮询刷新（hidden 暂停）。`public/style.css` 仅追加 `.pixiv-login-link` 几行样式。
- 测试/证据：`.artifacts/r61-webui-login/r61-4-login-check.mjs` + `.log`（26/26，headless Chromium 完整流程：打开→mock 授权页→粘贴回调→exchange→账号→退出；过期/授权失败/state 无效+重新发起恢复；zh/en；390×844 移动端；default/p2 双 Profile 隔离；WebUI 入口状态与 Profile 跟随；无效 profile；无 token/code/state 泄漏）；`r61-4-token-gate-check.mjs` + `.log`（5/5，AUTH_TOKEN 内存令牌门控）；截图 `r61-login-desktop-logged-out.png`/`r61-login-desktop-logged-in.png`/`r61-login-mobile-logged-out.png`。旧回归：r61-check 45/45、r61a 20/20、r61-3 16/16、R59 backend 47/47、旧主库 e2e 154/154、R59 WebUI 41/41、Pixiv WebUI 42/42。真实 OAuth 登录/回调 URL、真实 Pixiv 回跳地址形态需用户/lead 实测（本地仅 mock，不访问真实账号）。

### R61.4a 真实 OAuth 白屏反馈修复
- 真实流程：Pixiv 登录后常停在空白页 / `accounts.pixiv.net/post-redirect?return_to=...start?...code_challenge...`（**不含 code，不能换 token**），或提示打开 `pixiv://account/login?...&code=...`；开发者工具需在**新打开的 Pixiv 登录标签页**（不是 NAS 登录页）按 F12 → Network → Preserve log → 筛选全部/callback → 重新完成登录 → 找到 `callback` 请求（document，可能失败）→ 复制链接地址（含 `code=...&state=...`）回登录页粘贴；10min 过期/一次性 state 需重新发起；移动端无 F12 可在桌面浏览器对同一 Profile 完成一次（token 存 NAS，设备共用）。登录页 `public/pixiv-login.html`/`pixiv-login.js`（zh/en）已加入 `details#blank-help` 展开指引与步骤提示更新，保留所有旧 ID/关键按钮文字。
- `lib/sources/pixiv-auth.mjs` 新增导出 `parsePixivCodeOrUrl()` 并用于 `exchange()`：支持 ① callback URL（`code/state`）；② `pixiv://account/login?code=...&via=login`；③ `accounts.pixiv.net/post-redirect?return_to=<URL 编码 callback>`（递归解析 `return_to`，支持多重 URL 编码/无 scheme）；④ `code=...` / `code=...&via=login` / `?code=...` query / 裸 code / 整体 URL-encode / fragment `#code=...`；保守清理 code（URL-decode、长度≤512、仅 opaque 安全字符），**绝不从 `code_challenge`/`code_challenge_method` 误提取**；post-redirect 仅含 start/code_challenge 时返回缺少授权 code 且不调用 token endpoint。`body.state` 优先，缺失时兼容 callback URL 的 `state`；一次性/过期/归属校验保持不放宽（body.state 错误即使 URL state 正确也拒绝）。
- 测试：`r61-4-login-check.log` 32/32（原 26 项 + zh/en 白屏指引可见性 + 解析成功 7 类/URL state 兜底 1 项 + post-redirect start 防误取 + code_challenge 防误取 + state 不放宽 + code 精确匹配无泄漏）；`r61-4-code-parse-unit.log` 14/14（含 fragment/整体编码/坏字符拒绝等）；`r61-4-token-gate-check.log` 5/5；r61-check 45/45、r61a 20/20、r61-3 16/16。详见 `.artifacts/r61-webui-login.md`。

### R61.4c 真实 Pixiv App API 字段/分页修复
- `pixiv-app.mjs` following 读取真实 `user_previews`（每项 `{user:{id,name,account,profile_image_urls:{medium,...}},illusts,novels,is_muted}` → 解包 `user`），保留旧 mock `users` 兼容；`pixiv-account._loadFollowing` 头像增加 `profile_image_urls.medium`。
- `_paged` 改为按 `body.next_url` 翻页（绝对/相对 URL 直接请求；校验与配置的 App API 同源，防 Bearer 外发；沿用同一 headers/timeout/限速/认证；不再依赖 `list.length < pageLimit`）；直到 `next_url` 空/null、空列表或 `PIXIV_APP_MAX_PAGES`（默认40；真实30/页→每 restrict 最多1200；到达上限仍有 next_url → `truncated:true`）。旧 `users` 形状且始终 `next_url:null` 时保留 offset 兼容兜底；真实 `user_previews`/`illusts` 严格以 next_url 为准。following 支持 public/private 合并去重；bookmarks 的 illust/manga 两路由同样按 next_url 翻页。
- `request` 重试策略：默认仅幂等 GET 最多重试 1 次（429/5xx 原逻辑 + 网络/超时类错误 1 次短退避，`PIXIV_APP_NETWORK_RETRY_BACKOFF_MS` 默认 600ms）；POST（follow/add、follow/delete、bookmark/add、bookmark/delete）默认 0 重试，避免重复写；网络/超时最终错误统一 502 `upstream_unreachable`（保留旧缓存+error、UI 重试/刷新）。`PIXIV_APP_MAX_PAGES` 默认40、`PIXIV_APP_MIN_INTERVAL_MS` 默认120ms 保持。
- 测试：`.artifacts/r61-pixiv/r61-4c-app-pages-check.mjs`（14/14）覆盖真实 user_previews/medium 头像、following public23+private17→去重38、public illust30+manga5+private新8→去重43、每页5 next_url offsets、缓存不重复请求、maxPages40 truncated、GET socket reset 1次重试成功/持续失败只试2次保留旧缓存、POST 网络/5xx 不重试、旧 users 兼容兜底38、真实形态 follow/unfollow；`r61-4c-retry-unit.mjs`（15/15）覆盖 GET upstream_unreachable/proxy_timeout/ETIMEDOUT/ECONNRESET 各重试1次成功/失败、GET 5xx、POST 网络/5xx/429 不重试；mock 升级为默认真实 user_previews+next_url 并保留 `legacyFollowing`；r61-check45/r61a20/r61-3 16/pixiv-e2e144/旧主库154 全过。详见 `.artifacts/r61-pixiv-server.md` R61.4c 段。

### R61.5 订阅始终自动跟账户关注一致 + 关注同步错误分类/import 缓存优化
- **错误分类**：只有 `raw.error==='auth_required'`（登录失效/refresh 失败/needsRelogin）才返回 401 `auth_required`「Pixiv 登录已失效，请重新登录」；网络/超时（`upstream_unreachable`→502、`upstream_timeout`/`proxy_timeout`→504）、`rate_limited`→429、`upstream_forbidden`→403、`upstream_bad_response`/其他→502，消息明确“登录仍有效，请稍后重试”，不误报需要登录。`GET /following` 保持 200 缓存+`error` 字段（只读，不触发对账）。自动/手动同步失败写入 `autoSync.lastError`（安全 code/message/at），日志仅错误码/计数。
- **import 优化/单飞**：`POST /following/import` 默认 `_loadFollowing(false)` 优先用有效缓存（仅无缓存/过期或 `refresh:true` 才拉一次）；`_loadFollowing(true)` 并发单飞复用 `_followingRefreshPromise`；手动/自动 sync 共用 `_syncPromise` 防重入；仍保留 `userIds`/`all` 兼容 API 与返回字段。
- **自动始终一致**：登录成功（exchange / token fallback）立即后台触发一次自动同步；Profile 启动时若已 OAuth 登录也自动调度；之后每 Profile 定时自动同步（`PIXIV_FOLLOW_SYNC_INTERVAL_MS` 默认 `300000`=5min；生产建议 60000–3600000；测试可注入更短 50ms 起；timer unref、单飞）。`followSync` 始终 true、`firstImportDone` 始终 true（设置字段保留但忽略 false，不再阻断）。同步以完整 fresh following 为准：当前全部 following 自动创建订阅/重新启用并全部纳入 `managedTargets/knownFollowingIds`；不在 following 的任何 Pixiv 订阅（含手工添加）停用 `enabled:false/followState:'unfollowed'` 但**保留记录/文件/缓存**；重新关注恢复原订阅（不重复建）；following 中订阅被手工删除也会自动重建；外部删除/取关不删壁纸。仅完整且非 `truncated` 才变更；网络/上游错误/auth 失效/`truncated=true` 不改订阅与 known/managed（截断时 autoSync.lastError=`upstream_truncated` 下轮重试；auth_required 清 timer，重新登录自动重启）；退出登录清 timer、清 autoSync 记录（订阅保留）；Profile 删除 `dispose()` 清 timer 且写盘守卫避免在途同步重建目录。
- **autoSync 给 UI**：`GET /api/sources/pixiv/following` 新增 `autoSync:{enabled:true,syncing,lastSyncAt,nextSyncAt,lastError,lastResult:{created,disabled,enabled,unchanged},intervalMs}`（旧字段不变）；`GET/PUT /api/sources/pixiv/settings` 同样附加 `autoSync`（followSync/firstImportDone 恒 true）；`POST /following/sync` 手动立即触发一次并返回计数/updated autoSync；`GET /following` 仍只读不触发对账。旧 `pixiv-follow-state.json` 无/损坏/旧语义：自动按新规则重建（损坏备份 `.corrupt-*`），登录/启动自动全量对齐；`pixiv-follow-sync-status.json` 仅持久化安全计数/错误/时间。
- **测试**：新增 `r61-5-auto-follow-check.mjs`（30/30）：登录自动全导入/autoSync/settings强制/import缓存0拉取/新关注/手工订阅不在following停用保留+重关注恢复/外部取关保留文件/错误映射单测+真实网络502/限流429/403/502 upstream_bad_response/GET缓存+error/截断保守/并发GET与并发sync单飞/旧设置+旧state迁移/损坏state/真实auth_required 401+重登恢复/重启已登录自动同步/短interval定时发现新关注/token fallback重复触发/logout停timer。更新 `r61-check` 45/45、`r61a`（重写新语义）23/23；`r61-3` 16/16、`r61-4c` 14/14、`r61-4c-retry` 15/15、`r61-4-login` 32/32、`r61-4-token-gate` 5/5、Pixiv e2e 144/144、R59 backend 47/47、R60 persistence 16/16、旧主库 154/154；详见 `.artifacts/r61-pixiv-server.md` R61.5。

### R61.6 紧急：Pixiv access token 续期错误分类/瞬时重试/旧 needsRelogin 迁移恢复（登录闭环 P0）
- `pixiv-auth._tokenPost(..., {mode:'refresh'})` 分类：网络/超时/代理/HTTP 429/5xx/403/HTML 非 JSON/空响应/400 非 invalid_grant → 可重试 503 `pixiv_refresh_unavailable`「Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试」；只有 HTTP 400/401 JSON 明确 `invalid_grant` / `invalid refresh token` / `refresh token expired|revoked|invalid` / 401 `invalid_token` → definitive 401 `auth_required`「Pixiv 登录已失效，请重新登录」。authorization_code exchange 保持原 `pixiv_auth_failed` 契约。
- `ensureAccessToken` 仅 definitive invalid 才置/持久化 `needsRelogin:true, invalidRefresh:true, lastError:'auth_required'`，不重试；瞬时错误保留 tokens/refresh、`needsRelogin=false/invalidRefresh=false`、`lastError='pixiv_refresh_unavailable'`，内部短退避重试 2 次（默认 sleep 700ms、1800ms → 共 3 次尝试；`PIXIV_REFRESH_RETRY_DELAYS_MS` 可调；token 单次超时 `PIXIV_TOKEN_TIMEOUT_MS` 默认 18000ms，最坏总时长 <60s），仍失败抛 503 `pixiv_refresh_unavailable`（绝不 401）；下次请求/自动同步会再次 refresh。并发 `_refreshPromise` 单飞保持；成功后 `_storeFromTokenResponse` 清 `needsRelogin/invalidRefresh/lastError` 并持久化新 access/refresh/expires。
- 旧状态迁移：`init()` 读取旧 `pixiv-auth.json` 时，若 `needsRelogin:true` 且 `invalidRefresh!==true` 且有 `refreshToken` → 清除旧 needsRelogin（`needsRelogin=false/invalidRefresh=false/lastError='pixiv_refresh_unavailable'` 并写回 0600；warn 安全），下次请求自动尝试 refresh：成功恢复登录；若真 invalid_grant → 才置 needsRelogin/invalidRefresh true+401。新版本仅有 invalidRefresh:true + needsRelogin:true 的定论文件保持需重登（不再自动清）；无 refreshToken 的旧 needsRelogin 保持需重登。`refreshWithToken`（token fallback）同步按 refresh 分类并在成功时清标记；`logout` 清 flags。
- `status()` 语义：瞬时失败仍 `loggedIn:true, authMethod:'oauth', needsRelogin:false, error:'pixiv_refresh_unavailable'`；definitive invalid 才 `loggedIn:false, neesRelogin:true, error:'pixiv_relogin_required'`。`pixiv-account._followError` 增加 `pixiv_refresh_unavailable → 503`（非 401）；自动同步 catch 记录 `autoSync.lastError.code='pixiv_refresh_unavailable'`，**不清 timer**（nextSyncAt 保留）下轮重试；只有 auth_required 才清 timer/nextSyncAt。`GET following` 仍 200 缓存+error（对应 code），WPF 非 auth 错误显示暂时失败自动重试。
- 测试：`.artifacts/r61-pixiv/r61-6-refresh-check.mjs` → `r61-6-refresh-check.log` **17/17**：refresh 成功/清除标记/expires；瞬时 modes（ECONNRESET/timeout/500/429/403/HTML/empty/invalid_request）各 3 次尝试后 503、不误登出、保留 tokens/refresh、文件不写 true、status loggedIn true+error retryable；真实挂起 HTTP_PROXY 代理超时同瞬时；内部一次瞬时后重试成功；瞬时耗尽后下次请求恢复；6 并发 refresh 单飞；definitive 4 种（invalid_grant/Invalid refresh token/Refresh token has expired/401 invalid_token）各 1 次尝试→401/needsRelogin true/invalidRefresh true/文件/status/timer 语义；定论后后续 ensure 不再打 token endpoint；旧文件 needsRelogin:true 无 invalidRefresh 自动清标记+refresh 成功恢复；同旧文件 invalid_grant 才需重登；新版本 invalidRefresh:true 文件保持需重登；服务器集成 App 401→invalidate→refresh→原 API 重试成功、过期后瞬时 500 三次→sync 503/status loggedIn true/error retryable/autoSync lastError non-auth/nextSyncAt 保留/文件 false→下一轮自动恢复、definitive invalid_grant→401/status needsRelogin true/autoSync auth_required/nextSyncAt null/文件 true；日志/warn/错误无 token/refresh 泄漏。旧回归：r61-check 45/45、r61a 23/23、r61-3 16/16、r61-4c 14/14、r61-4c-retry 15/15、r61-5 30/30、R60 persistence 16/16、R59 backend 47/47、旧主库 154/154（本轮只改 auth token 刷新/account _followError，旧回归重跑通过）；详见 `.artifacts/r61-pixiv-server.md` R61.6。

### R61.7 Pixiv 订阅作品改用 OAuth App API（R18 作者作品为空/不全 + 首屏 25–61s 超时修复；保留 Web 回退）
- `pixiv-app.mjs`：`_paged` 增 `maxPages/pageLimit` 选项；新增 `userIllusts(userId,type,{maxPages})` 走 `/v1/user/illusts?user_id&type=illust|manga&offset&limit=30`（**不传 filter=for_ios**，next_url 翻页，OAuth Bearer/统一代理/限速；每类型最多 `PIXIV_APP_USER_WORKS_MAX_PAGES` 默认 2 页 1–10，到达上限仍有 next_url → `truncated:true`）；新增 `illustDetail(illustId)` 走 `/v1/illust/detail?illust_id=`（仅单作品保存/详情用，列表不逐作品调用）。新增导出 `mapPixivAppIllust(raw,{baseUrl})`：映射 id/sourceId/title/name/author(user.name)/authorId(user.id)/pageCount(page_count)/illustType(type)/xRestrict(x_restrict)/r18/isR18/tags/createTime(create_date)/width/height/illustType支持 supported/unsupportedReason；pages 优先 `meta_pages[].image_urls.original|large|medium`，单页 `meta_single_page.original_image_url` + image_urls；upstreamThumbUrl 优先 `image_urls.square_medium|medium|...`；R18 保留在列表（isR18/r18=true），includeR18 门控/缩略图/预览/下载不变。
- `pixiv-account.mjs`：新增 `_isOAuthAppReady()`（有 refreshToken 且 !needsRelogin）、`_fetchAppUserWorks(userId)`：并发起 illust/manga 两类 `userIllusts` 请求，按 id 去重按 createTime desc→sourceId desc 排序；`totalIds=去重后已取条数`，任一类型 truncated → truncated:true；manga 遇 404/403/upstream_bad_response 只 warn+skipped `{id:'manga',code}` 不拖垮 illust；其它认证/限流/网络错误上抛不静默降级；作者 404→user_not_found。新增 `_fetchAppWorkDetail`（App detail 映射，404→work_not_found）。新增每 Profile `createSubscriptionAdapter(base)` 由 `api.mjs` 在 runtime init 时克隆订阅适配器 Map 并覆盖 pixiv：`fetchWorks/listWorks` OAuth 就绪走 App API，`resolveCreator` 优先 following 缓存（含 medium 头像/name）否则 web 回退；`fetchWorkDetail/getWorkDetail` 同路径；`auth.needsRelogin/invalidRefresh` 时抛 auth_required（不静默回退不全 Web）；未登录/无 refreshToken 回退旧 Web 适配器；OAuth App API 瞬时/明确失败原样按 `pixiv_refresh_unavailable`/`upstream_unreachable`/`auth_required`/`rate_limited` 等上抛，不静默返回网页残缺列表。
- `pixiv.mjs` Web 回退：`fetchUserWorks` 逐作品结果中 `auth_required`/`upstream_forbidden`（受限/R18 403）只记 `skipped:{id,code}` 继续其它公开作品；限流/网络/上游故障仍抛错。未改保存/缩略图/preview R18 gate；App pages 直接供 existing `getThumbnail/getPreviewPage/download/_runJob` 使用（R18-only 无 Cookie 可预览/保存）；`_runJob` 保存 fresh detail 走 App `/v1/illust/detail`。
- 并发/缓存：复用 SubscriptionService `sync(id)` 按订阅 id 单飞（works 首次自动同步/refresh 并发共享同一 in-flight Promise，错误共享清理），随后读缓存；测试验证 3 并发 works 仅 1 次 illust+1 次 manga list、缓存二次 0 上游。env 新增 `PIXIV_APP_USER_WORKS_MAX_PAGES`（默认 2，1–10）；`PIXIV_APP_MAX_PAGES` 仍为全局安全上限。
- 测试：`.artifacts/r61-pixiv/r61-7-pixiv-works-app-check.mjs` 16/16（R18 作者 45 illust+5 manga/重复 id 去重/首屏24全R18/pageCount3单页映射/3 list+0 detail/缩略图与预览 R18 gate/includeR18/保存3页/截断60/3并发单飞/缓存/ manga 404跳过/OAuth错误不静默回退/Web回退受限单作品skipped/无泄漏）；旧回归 r61-check 45、r61a 23、r61-5 30、r61-3 16、r61-4c 14、r61-4c-retry 15、R60 persistence 16、R59 backend 47、pixiv-e2e 144（旧单作品受限断言更新为 skipped/work_not_found）；详见 `.artifacts/r61-pixiv-server.md` R61.7。

### R61.8 Pawchive deferred zip 附件识别（仅 deferred/temp_url/temp_expires，无 path/server/url）
- `kemono.mjs`：`parseFileEntry` 保留 `deferred/tempUrl/tempExpires`（无 path 时可从 temp_url 文件名派生 name）；`normalizePost` `collectArchive` 识别 deferred zip/cbz：`validateDeferredTempUrl` 仅 Pawchive 模式、仅 http(s) 无 userinfo、host 必须为 pawchive 根域（或 mock 配置的 base/fileBase/fallback 完全同源；其他 host 拒绝/warn 安全原因、不入 archives、不影响同帖其它附件）；`parseDeferredExpiry` 解析 temp_expires ISO（非法→null 未知过期）；archives 项增 `{deferred:true,tempUrl,tempExpires(O),tempExpiresAt(ms)}` 且 `originalUrl=tempUrl`；`hasArchives/archiveCount/archiveNames/supported` 自动正确；公开 works DTO 仍剥离 archives/tempUrl/originalUrl，只暴露 archive 元数据。deferred 图包无 path/server 不再 ignored 误判 non-image/unsupported。
- `subscriptions.mjs _runJob` 归档下载：deferred archive 缺失/临时链接过期（tempExpiresAt <= now）→ 重新 `fetchPost` 详情按同 name 取新 temp_url 后下载（同一 job 最多刷新一次）；下载遇 401/403/410（映射 upstream_forbidden/upstream_gone，另兜底 404 upstream_not_found）→ 重取详情刷新同 name temp_url 重试一次；仍失败明确 `archive_download_failed`（含 causeCode）；网络/超时/限流/过大不刷新重试；超 `maxArchiveBytes`（默认300MB、代码硬上限1GiB）由 http-client 在 Content-Length 预检阶段直接 413 `download_too_large`→job failed `archive_too_large`「图包 <name> 超过大小上限 <bytes> 字节」，不整包入内存/OOM、不落盘半成品（1.59GB zip 识别成功但保存明确 413，流式大图包另开任务）；普通 path/server zip、preview_only、R60.1、R58 解压/去重/修复保持不变。
- 测试：`.artifacts/r61-pixiv/r61-8-deferred-archive-check.mjs` 14/14（真实形态 file+2 jpg+deferred zip → pages3/archives1/deferred:true/tempUrl/tempExpires/works hasArchives/archiveCount/archiveNames/公开响应无签名；超大/evil host/坏 expiry/缺 name；小 zip 解压 5 页/归档 included/export/落盘；过期刷新不请求旧链接；401/403/410 各刷新重试一次成功；1.59GB Content-Length 提前拒绝 413 archive_too_large 无 OOM/无半成品；无泄漏）；旧回归 R58 archive e2e 54、R60.1 17、Kemono e2e 143、R61.7 16 全过；详见 `.artifacts/r61-pixiv-server.md` R61.8。
