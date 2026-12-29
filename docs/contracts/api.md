# API 契约（总览）

> 入口路由、通用响应/错误与 Work 结构；来源订阅契约见 [subscriptions.md](subscriptions.md)，用法见 [../usage.md](../usage.md)。改动契约必须同提交更新本文与测试。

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

## 作品（Work）

一个作品 = 一个壁纸项（多页）：

- 目录：`<壁纸库>/.../works/<source>_<id>/`（如 `sanity/works/pixiv_141121439/`），内含 `work.json` + 页面文件 `p<页码>.<ext>`；
- `work.json`（schema 1）：`id`（`<source>:<id>`）、`source`、`sourceId`、`title`、`author`、`authorId`、`sourceUrl`、`cover`、`pageCount`、`pages[].file`、`missingPages`…
- API：`/api/wallpapers?type=Work`；`/api/wallpapers/:id` 返回 `pages`；`/api/export` 含 Work；作品目录内的页面不单独列为壁纸；
- WebUI：作品卡片显示封面 + `×N` 页数角标 + 「作品」徽标，点击打开作品画廊（全部页面缩略图）；
- 作品可作为播放列表成员（播放列表 items 存 work id，`expand=items` 展开为含 pages 的 Work）。
