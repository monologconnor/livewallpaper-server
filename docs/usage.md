# LiveWallpaper Server — 用法与运维

> 由原 README 拆分；部署/环境变量/WebUI/安全与排障以本文为准，接口字段与错误码见 `docs/contracts/`，历史演进见 `docs/changelog.md`。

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
| `PIXIV_CACHE_TTL_MS` | `600000` | 订阅作品缓存有效期（10 分钟）；到期且已有缓存时先返回旧缓存并后台同步（仅启用中的订阅；显式 refresh=1 等待同步） |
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
| `KEMONO_CACHE_TTL_MS` | `600000` | Kemono 订阅作品缓存有效期（10 分钟）；到期且已有缓存时先返回旧缓存并后台同步（仅启用中的订阅；显式 refresh=1 等待同步） |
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
- **订阅 MVP 限制**：已支持 `pixiv`、`kemono` 两个来源；RSS/RSSHub 本轮不做（以后仅作为可选 `rss` 适配器：只最新条目、无全量历史/关注同步）。Pixiv 仅按数字用户 ID/主页 URL 订阅（不按用户名搜索）；Kemono 仅按创作者主页 URL/`service:userId`/（显式 source 时）数字 ID 订阅（不搜索、不按帖子 URL 订阅）；只读公开接口/非官方站点 API（可能变更/限流/需登录或 Cookie）；不保存 Pixiv ugoira、不保存 Kemono 视频/非图片附件/正文内嵌图、不做站内 like/收藏、不做批量/取消下载、不做定时自动同步（仅手动 sync 与缓存 TTL 惰性刷新）；保存任务在内存中、重启不恢复未完成任务；跨来源/跨 service 通过 `workId` 复合 key 隔离（Pixiv `pixiv:<id>`、Kemono `kemono:<service>:<postId>`），不会互相覆盖；仅作业内断点续传（进程重启不恢复）；Pixiv 原图→regular 回退仅针对 403/404/410。自动化测试仅针对本地 mock（mock Pixiv / mock Kemono），未访问真实 Pixiv/Kemono/真实登录/真实 NAS；真实 Kemono 的字段、Cloudflare、Cookie、文件域重定向需用户实测。
- Windows 客户端与设计文档见主仓库：https://github.com/GiantappMan/livewallpaper
- **代理 MVP 限制**：见「全局出网代理 → 已知限制」；无连接池、仅 Basic 代理认证、未实现 DELETE（用 PUT enabled=false）；真实代理/Kemono 连通性需用户 NAS 实测；`proxy_unreachable`/`proxy_auth_failed`/`proxy_timeout`/`proxy_bad_response` 为新增错误码，客户端（WPF）需映射文案。
