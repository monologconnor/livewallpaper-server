# LiveWallpaper Server（v1）

壁纸索引与播放列表服务端，带原生 WebUI；可部署在任何支持 Docker 或 Node.js 22+ 的主机（NAS、Linux、Windows、K8s）。
**零外部 npm 依赖**：只用 Node.js 内置模块，不需要 `npm install`，镜像里没有 `node_modules`。
视频封面由系统 `ffmpeg` 截帧生成（不是 npm 依赖；没有 ffmpeg 时视频退化为播放占位）。

Windows 客户端与设计文档在主仓库：https://github.com/GiantappMan/livewallpaper

```
livewallpaper-server/
├── server.mjs          HTTP 服务：路由、/api 网关、/files 文件流、/covers 封面、WebUI 静态托管
├── lib/
│   ├── api.mjs         /api/* 处理函数（健康检查、扫描、壁纸、播放列表、导出、Profile、订阅占位）
│   ├── profiles.mjs    Profile 注册表、默认迁移、X-Profile / ?profile 解析
│   ├── feed-store.mjs  订阅占位存储（sources/subscriptions/candidates/preferences，只读预埋）
│   ├── sources/registry.mjs  来源适配器注册表（R33a 预埋，当前为空）
│   ├── covers.mjs      视频封面：ffmpeg 截帧、串行队列、.part 原子写、失败重试
│   ├── scanner.mjs     递归扫描器：类型识别、稳定 id、忽略目录、上限截断、Work（work.json）
│   ├── store.mjs       config.json / playlists.json 读写（原子写 + 损坏自动备份重建）
│   └── errors.mjs      统一 HttpError（转 JSON 错误体）
├── public/
│   ├── index.html      WebUI 骨架
│   ├── app.js          WebUI 交互（原生 JS，无构建；含 Profile 选择器/管理）
│   └── style.css       深色主题样式
├── data/               运行时数据，不入库：profiles.json、profiles/<id>/{config,playlists,占位,covers}、
│                       config.json（全局 server 段）、config.legacy.json（迁移备份）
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
cp .env.example .env        # 编辑 .env：WALLPAPER_DIR 必填；HOST_PORT / TZ 可选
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
| GET | `/api/sources` | 只读：空来源适配器注册表 + configured（R33a 占位） |
| GET | `/api/subscriptions`、`/api/subscriptions/:id` | 只读占位（当前恒空） |
| GET | `/api/candidates`、`/api/preferences` | 只读占位（当前恒空）；以上占位接口的写操作返回 501 `not_implemented` |
| GET | `/files/:rootId/*` | 文件流（HTTP 模式与 WebUI 预览），支持 Range，防目录穿越 |
| GET | `/covers/:id` | 视频封面 JPEG（`id` 为 16 位 hex），404 JSON 表示还没生成 |
| GET | `/` | WebUI |

约定：

- 壁纸 id = `sha1(rootId + ':' + relPath)` 前 16 位，文件改名才会变。
- 视频壁纸额外带 `cover: {url:"/covers/<id>", mime:"image/jpeg"}`；图片/动图或封面未生成时为 `null`。
- 播放列表 id = `pl_` + 8 位十六进制。
- `expand=items` 时若成员在当前索引里找不到，会被跳过，并额外返回 `missingCount`。
  （播放列表原始 `items` 里的失效 id 不会被静默删除，`PUT /items` 才会真正覆盖。）
- 扫描上限由 `scan.maxFiles` 控制（默认 20000），超出时 `truncated=true` 并跳过剩余文件。
- 除 `/api/profiles*` 外，所有 `/api/*`、`/files/*`、`/covers/*` 都属于 `X-Profile` 请求头（首选）或 `?profile=` 指定的 profile，缺省为 `default`；两者冲突 400 `profile_conflict`、非法 400 `invalid_profile`、未知 404 `profile_not_found`。`/files`、`/covers` 没有 header 能力，需在 URL 带 `?profile=<id>`。
- `/files` 与 `/covers` 的 `?token=` 只用于浏览器媒体元素；`/api/*` 只接受 `Authorization: Bearer`。当前 Windows 客户端不发送 token，启用 `AUTH_TOKEN` 前请读「部署要点」。

## 订阅预埋（R33a）

- `work.json` 可选字段：`state`（`local` / `metadata-only`）、`subscriptionId`、`pages[].remoteUrl/size/mime`；metadata-only 页 `cover` 可缺省。
- 只读占位 API：`/api/sources`、`/api/subscriptions`、`/api/candidates`、`/api/preferences`；写操作返回 `501 not_implemented`。
- 空 sources 适配器注册表（`lib/sources/registry.mjs`）；占位存储（`lib/feed-store.mjs`，per-profile 路径预留）。
- 不做抓取/下载/质检/推荐/订阅 UI。
- **现状（R33a 仅预埋）**：没有任何真实来源适配器（Pixiv 等均未注册），也不支持添加订阅、浏览订阅、喜欢/收藏落盘或下载任务；所有写接口返回 501。后续接入 Pixiv 订阅源需要新增：真实 source adapter（list/fetch）、可写订阅/候选/偏好存储、任务队列与凭证安全存储、下载落地 Work 目录与去重/限速策略。

## 作品（Work）

一个作品 = 一个壁纸项（多页）：

- 目录：`<壁纸库>/.../works/<source>_<id>/`（如 `sanity/works/pixiv_141121439/`），内含 `work.json` + 页面文件 `p<页码>.<ext>`；
- `work.json`（schema 1）：`id`（`<source>:<id>`）、`source`、`sourceId`、`title`、`author`、`authorId`、`sourceUrl`、`cover`、`pageCount`、`pages[].file`、`missingPages`…
- API：`/api/wallpapers?type=Work`；`/api/wallpapers/:id` 返回 `pages`；`/api/export` 含 Work；作品目录内的页面不单独列为壁纸；
- WebUI：作品卡片显示封面 + `×N` 页数角标 + 「作品」徽标，点击打开作品画廊（全部页面缩略图）；
- 作品可作为播放列表成员（播放列表 items 存 work id，`expand=items` 展开为含 pages 的 Work）。

## WebUI

- 顶栏：搜索（防抖 + 回车）、类型筛选、壁纸库筛选、重新扫描、设置、播放列表。
- 壁纸网格：懒加载缩略图；缩略图用「底层模糊 + 上层 contain」两层（图片与视频封面共用），
  竖图/宽图不会被裁切；视频有封面时显示封面，否则显示播放占位；点卡片开灯箱或 `<video>` 播放。
- 多选：卡片右上角复选框，底部浮出操作条，可加入已有播放列表或「新建并加入」。
- 播放列表：新建、重命名、删除、成员上移/下移/移除、播放时长（`mm:ss`）与随机播放开关。
- 全部操作走 API，成功后只刷新对应区域，不整页刷新。

## 安全说明

- 局域网默认无鉴权，**等同把壁纸库文件暴露给同网段所有人**（能访问端口即可看/下载壁纸文件、改配置与播放列表）。
- 要放到公网/不可信网络：不要直接映射 8686。优先 VPN/Tailscale；否则必须套 HTTPS 反向代理（Caddy/Nginx）并限制来源。
  设置 `AUTH_TOKEN` 可以保护 `/api`、`/files`、`/covers`，但**当前 Windows 客户端不发送 token，启用后会 401**（仅浏览器/WebUI 可用）；
  客户端 token 支持是后续项，可信局域网直连客户端时可保持 `AUTH_TOKEN` 为空并用防火墙/VLAN 隔离。
- WebUI 的 token 存于浏览器 `localStorage`；媒体 URL 用 `?token=`，注意访问日志/浏览器历史，务必 HTTPS 且限制日志权限。
- `/files/*` 的双重防护：先按段拒绝 `..`、编码过的 `/`、空段，再 `path.resolve` + `realpath`
  校验最终路径仍在 root 内（含符号链接逃逸）。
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
- Windows 客户端与设计文档见主仓库：https://github.com/GiantappMan/livewallpaper
