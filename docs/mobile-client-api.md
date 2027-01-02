# LiveWallpaper Server 移动端接入与功能规格（Remote-only）

- 文档版本：1.0（2027-01-01）
- 服务端基线：`livewallpaper-server` 仓库 `5746044`（API 运行时版本 1.0.0；对应 Windows 桌面客户端远程模式）
- 目标读者：手机客户端（Android/iOS/HarmonyOS 均可）开发 Agent
- 更多细节：[API 总览](contracts/api.md)、[订阅来源契约](contracts/subscriptions.md)、[用法与运维](usage.md)

> **唯一架构原则**：手机客户端只做 **Remote-only**，即“服务器地址 + 可选 Bearer token + 当前 Profile”。**不实现本地模式**：不扫描手机本地壁纸目录、不读取/写本地壁纸库、不直连 Pixiv/Pawchive/Kemono、不保存上游 Cookie/token。所有壁纸库、播放列表、订阅缓存、保存任务、Pixiv OAuth 凭据与出网代理都在 NAS 服务端；手机只做 API 调用、展示、播放/查看和下载结果。

---

## 1. 功能范围（对齐桌面客户端远程模式）

| 模块 | 手机端需要提供的能力 | 服务端接口 |
|---|---|---|
| 连接与设置 | 填写/规范化服务端地址、测试连接、可选访问令牌；记住最近使用的服务器与 Profile | `GET /api/health` |
| Profile 管理 | 列表、创建、改名、删除（default 不可删）、切换当前 Profile；切换后所有数据按 Profile 隔离重载 | `/api/profiles*`、`GET /api/config` |
| 壁纸库浏览 | 分页、搜索、类型筛选（Img/Video/AnimatedImg/Work）、壁纸库筛选；查看视频封面；播放/查看媒体；作品多页查看 | `GET /api/wallpapers`、`GET /api/wallpapers/:id`、`GET /api/export`、`/files`、`/covers` |
| 壁纸库刷新 | 刷新列表/健康状态/重新扫描服务端库；检测其他设备改动 | `GET /api/health`、`POST /api/scan`、`GET /api/export` |
| 播放列表 | 列表、查看详情（可展开成员）、新建、改名、改时长/随机、覆盖成员顺序、删除 | `/api/playlists*` |
| 删除已保存内容 | 删除单条/批量删除壁纸或已保存 Work；可选保留/同步取消远端收藏 | `DELETE /api/wallpapers/:id`、`POST /api/wallpapers/batch-delete`、`DELETE /api/subscriptions/:id/works/:sourceId/save` |
| 订阅源 | 读取来源适配器（Pixiv、Kemono/Pawchive）、订阅列表/单条、解析输入、添加、启停、改名/间隔、删除、立即同步 | `/api/sources`、`/api/subscriptions*` |
| 订阅作品浏览 | 分页/每页 50、当前订阅内搜索、R-18 元数据/隐藏/揭示、缩略图、原图页预览 | `/api/subscriptions/:id/works`、`/thumbs`、`/avatars`、`/previews` |
| 保存到服务器库（喜欢） | `like` 发起保存/补全图包、轮询任务进度、取消、查看保存队列/调优先级/取消全部；完成后刷新壁纸库 | `/api/subscriptions/:id/works/:sourceId/like`、`/api/works-save-jobs*`、`/api/works-save-queue*` |
| Pixiv 账号（可选） | OAuth 登录/状态/登出、关注设置、关注列表与同步/导入、关注/取关、收藏列表、收藏保存、收藏同步失败重试 | `/api/sources/pixiv/*` |
| 服务端全局代理（管理向，可选） | 读取/设置服务端出网代理、测试代理连通性；桌面客户端通常只由 WebUI 管理，手机端可按需做高级设置页 | `/api/network-settings*` |

**明确不做 / 不属于手机端**：本地文件扫描与本地壁纸库（`type=local`）、桌面端托盘/开机启动/本地窗口渲染、直接调用上游 API、保存上游账号凭据到手机、修改服务端文件系统路径之外的运维操作。服务端 `POST /api/scan` 仅表示“让 NAS 重扫它自己的壁纸库”，不是手机本地扫描。

---

## 2. 连接、认证与 Profile 上下文（最重要的通用规则）

### 2.1 Base URL

- 用户输入示例：`http://192.168.1.10:8686` 或 `wallpaper.example.com:8686`。
- 规范化建议：去首尾空白；缺少 `http://`/`https://` 时补 `http://`；去掉末尾 `/`。**不要**把 `/api` 写进 Base URL。
- 所有 API 地址 = `BaseURL + 路径`（如 `GET {base}/api/health`）。

### 2.2 请求头与 Profile 隔离

除 **Profile 管理**（`/api/profiles*`）和 **全局代理设置**（`/api/network-settings*`）外，全部业务接口按 Profile 隔离：

```
X-Profile: <profileId>
```

- 缺省为 `default`。
- `/api/profiles*`、`/api/network-settings*` **忽略** `X-Profile`（不必发送）。
- 不支持自定义头的媒体 URL（`/files`、`/covers`、`/thumbs`、`/avatars`、`/previews`、`/api/sources/pixiv/bookmarks/illusts/:id/thumb`）用查询参数 `?profile=<profileId>`；也可以同时带 `X-Profile`，但请求头与 `?profile=` 冲突时返回 `400 profile_conflict`。
- 未知 Profile 返回 `404 profile_not_found`；非法 Profile 返回 `400 invalid_profile`。
- **切换 Profile 是客户端本地动作**：服务端没有“全局当前 Profile”。更新本地 `activeProfileId`，此后所有 `/api` 带新 `X-Profile`、所有媒体 URL 带新 `profile=`；按 `(baseUrl, profileId)` 重建/失效客户端缓存，避免 A Profile 的数据/草稿串到 B。

### 2.3 可选访问令牌（AUTH_TOKEN）

- 服务端未配置 `AUTH_TOKEN`：局域网内无鉴权，手机端保持 `Authorization` 可选为空。
- 服务端配置 `AUTH_TOKEN` 后：
  - 所有 `/api/*` 必须带 `Authorization: Bearer <token>`（**不支持** `?token=`）；
  - 媒体/图片端点支持 `Authorization: Bearer <token>` 或 `?token=<token>`（`/files`、`/covers`、`/thumbs`、`/avatars`、`/previews`、Pixiv 收藏缩略图）。
  - 手机端应提供“可选访问令牌”输入；构造媒体 URL 时若启用了 token，在 query 追加 `token=<token>`（注意不要打印/记录 token 与完整签名 URL）。
- 兼容性提醒：当前 Windows 桌面客户端不发送 Authorization，**同一个 NAS 开启 AUTH_TOKEN 会使 Windows 桌面客户端 401**；若用户同时用桌面客户端，建议保持 token 关闭或仅对手机走 HTTPS/反代鉴权。手机端实现可选 Bearer 即可兼容两种部署。

### 2.4 统一错误格式

```json
{
  "error": { "code": "invalid_target", "message": "可读错误信息" }
}
```

- HTTP 401 带 `WWW-Authenticate: Bearer`。
- 某些错误有额外顶层字段：如 `409 already_subscribed` 带 `existingId`；`POST /api/subscriptions/parse` 失败除标准 `error` 外还带 `ok:false,errorCode,service?`。
- 建议手机端按 `error.code` 做本地化/分支，不直接依赖 `message` 文案；`causeCode`（保存任务失败）用于区分网络/上游原因。

### 2.5 超时与轮询建议

| 调用 | 建议 |
|---|---|
| 普通 GET/POST | 连接/读取 15–20s；GET 幂等请求遇到网络/超时可短退避重试 1–2 次 |
| 订阅 `works` / `sync` / Pixiv `following` / `bookmarks` | 可能触发上游同步，桌面端对 Pixiv 关注/收藏/作品列表用了 330s 长超时；建议 60–330s 可配置，不要 20s 直接判失败 |
| `/api/export` | 大库全量快照，可能较大；给 ≥60s 并做好分页/缓存（需要分页时用 `/api/wallpapers`） |
| 保存任务 | 异步：发起后每 600–1000ms 轮询 `GET /api/works-save-jobs/:id`，直到 `done/failed/canceled`；不要在 HTTP 请求里同步等下载完成 |
| 库变更检测 | 轮询 `GET /api/health`（轻量，取 `revision` 与 `libraryUpdatedAt`）；变化后刷新导出/列表；默认不上来就高频轮询，切换页面/回到前台时查一次即可 |

---

## 3. 核心数据模型（字段清单）

> 下面用伪 TypeScript 表示；所有服务端对象均为 JSON 字段，未知额外字段请忽略（向前兼容）。

### 3.1 Profile / Health / Config

```ts
Profile { id: string; name: string; createdAt: string; updatedAt: string; isDefault: boolean }
ProfileList { schema: 1; defaultProfile: "default"; profiles: Profile[] }
Health {
  ok: true; version: string; time: string;
  roots: { id: string; label: string; path: string }[];
  wallpaperCount: number; playlistCount: number;
  profile: { id: string; name: string };
  revision: number; libraryUpdatedAt: string | null;
  pendingCount: number;
}
ConfigView { server: { name?: string; /* 其余全局 server 字段按服务端返回 */ }; roots: {id:string;label?:string;path:string}[]; scan: { maxFiles?: number } }
```

### 3.2 Wallpaper（`/api/wallpapers`、`/api/export`）

普通壁纸：

```ts
Wallpaper {
  id: string;                 // sha1(rootId + ':' + relPath) 前 16 位
  rootId: string;
  relPath: string;            // 相对壁纸库路径，客户端按 / 分段编码
  name: string;               // 文件名
  type: "Img" | "Video" | "AnimatedImg" | "Work";
  size: number; mtime: string;
  cover: null;                // 图片/动图；视频为 {url:"/covers/<id>", mime:"image/jpeg"} 或封面未生成时 null
}
```

Work（多页作品）：

```ts
Work extends Wallpaper {
  type: "Work";
  title: string; author: string | null; authorId: string | null;
  source: string; sourceId: string; sourceUrl: string | null;
  state: "local" | "metadata"; subscriptionId: string | null;
  pageCount: number; cover: {url:string;mime:string} | null;
  pages: Array<{ page: number; name: string; relPath?: string; type?: string; remoteUrl?: string; size?: number; mime?: string; downgraded?: boolean }>;
  archiveIncluded?: true; archiveCount?: number; archivesIncluded?: {name:string;imageCount:number}[];
}
```

- Work 目录内 `work.json` + 页面文件只作为一条 `Work` 返回，不会把页面再单独列为壁纸。
- 保存任务进行中，`/api/export` 和 `/api/wallpapers` 列表可能包含 **pending 占位**：`{ id, type:"Work", pending:true, pendingState:"downloading"|"queued", jobId, progress, source, sourceId, title, author, subscriptionId, hasArchives }`；无本地文件，不应直接请求 `/files` 播放。
- `GET /api/export` 的 `version/serverTime/wallpapers/playlists/profile/revision/libraryUpdatedAt` 是一次性全量快照；`profile` 必须与请求的 Profile 一致，否则说明上下文错乱，应重载 Profile。

### 3.3 Playlist

```ts
Playlist {
  id: string;                 // pl_ + 8 hex
  name: string;               // 1..100 字符
  items: string[];            // 壁纸 id（去重，保持顺序；可包含 Work id）
  settings: { duration: string; shuffle: boolean }; // duration 形如 "01:00"/"10:30"/"hh:mm:ss"；默认 "01:00", shuffle:false
  createdAt: string; updatedAt: string;
}
```

`GET /api/playlists/:id?expand=items` 时 `items` 为完整 Wallpaper[]，缺失成员被跳过并返回 `missingCount`（原始 items 不变；只有 `PUT /items` 才真正覆盖）。

### 3.4 Subscription / Works / Save Task

```ts
Subscription {
  id: string;                 // sub_ + 12 hex
  source: "pixiv" | "kemono" | string;
  sourceName: string; target: string; userId: string;
  service?: string; serviceName?: string | null; // Kemono/Pawchive 的 patreon/fanbox...
  name: string | null; displayName: string;
  avatarUrl: string | null;   // 服务端代理路径 /avatars/<id>，不是上游 URL
  enabled: boolean; intervalMin: number;
  lastSyncAt: string | null; lastError: null | {code:string;message:string;at?:string};
  syncState: "idle" | "syncing" | "ready" | "error"; state: string;
  worksCount: number | null; createdAt: string; updatedAt: string;
  followState?: "following" | "unfollowed" | string; followVisibility?: "public" | "private";
}

WorksPage {
  schema: 1; subscriptionId: string; subscription: Subscription;
  total: number; unfilteredTotal: number; query: string; q: string;
  page: number; pageSize: number; size: number; items: WorkItem[];
  hasMore: boolean; r18Count: number; r18Hidden: number;
  fetchedAt: string | null; stale: boolean; truncated: boolean;
  lastSyncAt: string | null; error: null | {code:string;message:string};
}

WorkItem {
  source: string; sourceName: string; serviceName?: string;
  sourceId: string; workId: string;       // 如 kemono:patreon:<postId> / pixiv:<illustId>
  title: string; author: string | null; authorId: string | null; sourceUrl: string;
  pageCount: number; supported: boolean; unsupportedReason: string | null;
  isR18: boolean; r18: boolean;           // 列表默认返回 R-18 元数据；缩略图需显式 includeR18
  tags: string[];
  thumbUrl: string | null; thumbnail: string | null; previewUrl: string | null; // 服务端代理相对路径；不支持/archive-only 可能为 null
  saveState: "not_saved" | "queued" | "downloading" | "saved" | "failed";
  saved: boolean; liked: boolean; inLibrary: boolean;
  progress: null | SaveProgress; error: null | {code:string;message:string};
  workId: string; savedAt: string | null; likedAt: string | null; savedWorkId: string | null;
  hasArchives: boolean; archiveCount: number; archiveNames: string[];
  archiveIncluded: boolean; needsArchiveRepair: boolean; repairing: boolean;
  archivesIncluded: {name:string;imageCount:number}[]; unsupportedArchives: string[];
  duplicateDirectCount: number;
  isBookmarked?: boolean | null; favoriteSync?: PixivFavoriteSync | null; favoriteSyncError?: {code:string;message:string} | null;
  // 其余来源原始元数据（如 xRestrict/illustType/workType/published/readingTime 等）会透传
}

SaveProgress {
  done: number; total: number;
  phase: "pages" | "archive_download" | "archive_extract" | "finalizing";
  doneBytes?: number; totalBytes?: number; archiveIndex?: number; archiveCount?: number;
}

SaveJob {                    // GET /api/works-save-jobs/:id，以及 /works-save-queue 的 items/recent 项
  id: string; subscriptionId: string; source: string; sourceId: string; workId: string;
  title: string; author: string; hasArchives: boolean;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  repair: boolean; queuePosition: number;
  cancelable: boolean; canceling: boolean;
  progress: SaveProgress; receivedBytes: number;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
  error: null | {code:string;message:string;causeCode?:string};
  result: null | SaveResult;
}

SaveResult {
  saved: true; alreadySaved: boolean; repaired: boolean;
  workId: string; subscriptionId: string; workDir: string;
  pageCount: number; sizeBytes: number; quality: Record<string, number>;
  fallbacks?: unknown[]; warning: string | null; skippedDirectCount?: number;
  archiveIncluded: boolean; archivesIncluded: {name:string;imageCount:number}[]; archiveCount: number;
  favoriteSync?: PixivFavoriteSync;
}

QueueSnapshot {
  items: SaveJob[];           // 运行 + 等待执行顺序
  activeJobId: string | null;
  runningCount: number; queuedCount: number; pendingCount: number; maxQueue: number;
  recent: SaveJob[];          // 最近失败/取消最多 10 条
}
```

### 3.5 Pixiv 账号数据（`/api/sources/pixiv/*`）

```ts
PixivAuthStatus {
  configured: boolean; loggedIn: boolean;
  authMethod: "oauth" | "cookie" | "none";
  account?: { userId: string; name: string; avatarUrl?: string | null };
  tokenExpiresAt?: string | null;
  hasCookieFallback: boolean; needsRelogin?: boolean;
  note?: string; error?: string;
}
PixivSettings {
  followSync: boolean; followVisibility: "private" | "public";
  bookmarkVisibility: "private" | "public"; syncBookmarks: boolean; firstImportDone: boolean;
  autoSync: { enabled: true; syncing: boolean; lastSyncAt: string|null; nextSyncAt: string|null;
              lastError: null|{code:string;message:string;at:string|null};
              lastResult: null|{created:number;disabled:number;enabled:number;unchanged:number;truncated?:boolean};
              intervalMs: number };
}
PixivFollowingPage {
  items: Array<{ userId: string; name: string; avatarUrl?: string | null;
    subscribed: boolean; subscriptionId: string | null; subscriptionEnabled: boolean | null;
    followState: string; lastSyncAt: string | null }>;
  count: number; lastSyncAt: string | null; source: "pixiv";
  truncated?: boolean; error?: unknown; autoSync: PixivSettings["autoSync"];
}
PixivFavoriteSync {
  state: "synced"|"pending"|"failed"|"skipped"|"local_only"|"removed";
  action: "add"|"delete"; visibility: "private"|"public"|null; updatedAt: string|null;
  error?: { code: string; message: string };
}
PixivBookmarksPage {
  items: Array<{ illustId: string; id: string; source:"pixiv"; sourceId: string; title:string; author:string|null; authorId:string|null;
    pageCount:number; illustType?:number; isR18:boolean; tags?:string[]; bookmarked?:boolean; visibility?:string|null;
    thumbUrl:string|null; sourceUrl:string; saved:boolean; inLibrary:boolean; saveState:string;
    isBookmarked:boolean; favoriteSync?:PixivFavoriteSync|null; localOnly?:boolean; virtual?:boolean }>;
  total: number; bookmarkedCount: number; localOnlyCount: number;
  page: number; size: number; offset: number; nextCursor: string | null; hasMore: boolean;
  lastSyncAt: string | null; source:"pixiv"; virtualSubscriptionId?: string;
  truncated?: boolean; error?: unknown;
}
```

---

## 4. 接口清单（按功能分组）

> 所有 `/api` 请求成功返回 JSON（`Content-Type: application/json; charset=utf-8`）；除特别说明外返回 `200`。`X-Profile` 规则见 §2.2。
> 下表中的 `来源` 标明 `[桌面基线]`（Windows 客户端远程模式已使用）、`[服务端能力]`（服务端提供，手机端可按需/增强实现）。

### 4.1 连接、健康、配置、扫描

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `[桌面基线]` 测试连接/轻量刷新：返回 `Health`（含当前 Profile、`revision`、`libraryUpdatedAt`、`pendingCount`）。首次会触发服务端按需扫描 |
| GET | `/api/config` | `[服务端能力]` 读当前 Profile 的 `roots`/`scan` + 全局 `server`；手机端一般只读展示 |
| PUT | `/api/config` | `[服务端能力/管理]` 顶层按 key 合并；`{roots:[{id,label,path}]}` 可更换当前 Profile 壁纸库（服务端路径），带 roots 后自动重扫。非必要不要做普通设置项 |
| POST | `/api/scan` | `[服务端能力]` 让服务端重扫当前 Profile：`{scanned,added,removed,durationMs,truncated,profile}`；手机端可做“刷新服务端壁纸库”按钮 |

### 4.2 Profile 管理（无需 Profile 上下文）

| 方法 | 路径 | 请求 / 响应 |
|---|---|---|
| GET | `/api/profiles` | `ProfileList`（`schema`, `defaultProfile`, `profiles[]`） |
| POST | `/api/profiles` | `{name:string, roots?:[], scan?:{}}` → `201 Profile`。**新 Profile 默认 roots 为空**（不继承 default）；若需直接配置可传 roots；手机端通常只传 `{name}` |
| GET | `/api/profiles/:id` | `Profile` |
| PATCH | `/api/profiles/:id` | 只允许 `{name}` → `Profile`；传 `id/roots/scan/...` 返回 `400 invalid_body` |
| DELETE | `/api/profiles/:id` | `{ok:true,id}`；删除 `default` 返回 `400 default_profile_protected`，只删服务端 Profile 数据，不删壁纸库文件 |

**连接 + Profile 启动流程**：① 规范化地址 → ② `GET /api/health`（带上次选中的 `X-Profile`；404 `profile_not_found` 则回退 `default`）→ ③ `GET /api/profiles` 刷新列表 → ④ 校验本地 `activeProfileId` 是否存在，不存在则选 `default` → ⑤ 保存 `serverBaseUrl`、`activeProfileId`、可选 token 到本地安全存储 → ⑥ 进入对应页面拉数据。切换 Profile 只需重复 ② 之后步骤并清理 `(baseUrl, profileId)` 维度缓存。

### 4.3 壁纸库、媒体与删除

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/wallpapers` | `[桌面基线可用替代导出]` 查询参数：`q`（匹配 name/title/author/sourceId/relPath），`type=Img,Video,AnimatedImg,Work`（可逗号多选；未知值 400 `invalid_query`），`root=<rootId>`，`page`（默认 1），`size`（默认 50，1..200）。返回 `{total,page,size,items:Wallpaper[]}`；含保存中 pending 占位 |
| GET | `/api/wallpapers/:id` | `[桌面基线]` 单条完整对象（Work 含 `pages[]`）；不存在 `404 wallpaper_not_found` |
| GET | `/api/export` | `[桌面基线]` 全量快照 `{version,serverTime,wallpapers,playlists,profile,revision,libraryUpdatedAt}`。桌面端远程列表使用它；手机端大数据量建议主列表用分页 `/api/wallpapers`，只在需要完整同步/播放列表时用 export |
| POST | `/api/wallpapers/batch-delete` | `[桌面基线]` `{ids:string[], keepBookmark?:boolean}`，最多 200 个去重；返回 `{ok,deletedCount,failedCount,totalCount,freedBytes,results:[{id,ok,removedFiles,freedBytes,favoriteSync?,keptBookmark?}]}` |
| DELETE | `/api/wallpapers/:id` | `[桌面基线]` 删除单条（`?keepBookmark=1` 保留远端 Pixiv 收藏）；返回 `{ok,id,type,removedFiles,freedBytes,favoriteSync?,keptBookmark?}` |

**媒体 URL 构造**（服务端返回的 `cover.url`/`thumbUrl`/`previewUrl` `/avatars/...` 都是**相对路径**，手机端必须拼 BaseURL 并处理 Profile/Token）：

| 媒体 | URL 模板 | 说明 |
|---|---|---|
| 壁纸原文件/视频 | `/files/{rootId}/{relPath}`（relPath 按 `/` 分段 `encodeURIComponent`） | 支持 `HEAD/GET` 与 `Range`（视频拖动进度条用 206）；返回 MIME；`404 root_not_found`/`403 forbidden` |
| 视频封面 | `/covers/{wallpaperId}` | JPEG；`404` JSON 表示封面尚未生成，可轮询/等一下或显示占位 |
| 订阅作品缩略图 | `/thumbs/{subscriptionId}/{sourceId}` | 服务端代理并缓存；R-18 必须 `?includeR18=1` 或 `X-Include-R18: 1`，否则 `403 r18_not_allowed`。优先直接用 WorkItem 的 `thumbUrl` |
| 订阅头像 | `/avatars/{subscriptionId}` | 服务端代理缓存；API 返回 `avatarUrl` 已是该相对路径 |
| 订阅作品原图页预览 | `/previews/{subscriptionId}/{sourceId}/{pageIndex}` | 0-based 页索引；原图代理、不落盘壁纸库；R-18 需 `includeR18=1`；用于订阅作品详情/灯箱看图，不等于“保存” |
| Pixiv 收藏缩略图 | `/api/sources/pixiv/bookmarks/illusts/{illustId}/thumb` | 二进制图片；R-18 需 `includeR18=1`；API 返回的书签项 `thumbUrl` 也指向此路径 |
| 媒体鉴权 | `?profile=<profileId>&token=<token>`（可选） | 媒体元素无法带 Header 时用 query；`X-Profile`/`Authorization` 有冲突按服务端错误处理。建议统一封装 `mediaUrl(relativePath, profileId)` |

### 4.4 播放列表

| 方法 | 路径 | 请求 / 响应 |
|---|---|---|
| GET | `/api/playlists` | `Playlist[]` |
| POST | `/api/playlists` | `{name:string, items?:string[]}` → `201 Playlist` |
| GET | `/api/playlists/:id` | `Playlist`；`?expand=items` 返回 `items: Wallpaper[]` 及可选 `missingCount` |
| PATCH | `/api/playlists/:id` | `{name?:string, settings?:{duration?:string; shuffle?:boolean}}`；`settings` 为 partial（只改一个字段不冲掉另一个）；至少一个字段，返回 `Playlist` |
| PUT | `/api/playlists/:id/items` | `{items:string[]}` 覆盖成员与顺序 → `Playlist`；id 需为已存在的壁纸条目（Work/普通） |
| DELETE | `/api/playlists/:id` | `{ok:true}` |

- `id` 始终为字符串；`items` 保存的是壁纸/作品 **id**，不是 relPath。
- 播放列表本身不驱动服务端播放；播放由客户端根据展开后的 Wallpaper/Work 页面 URL 与 settings 实现（服务端提供数据与持久化）。

### 4.5 来源与订阅（`/api/sources`、`/api/subscriptions*`）

| 方法 | 路径 | 请求 / 响应 |
|---|---|---|
| GET | `/api/sources` | `[桌面基线]` `{schema,readonly:true,adapters:[{id,name,displayName,description,capabilities,order,ready,services?,authRequired,available,authConfigured,...}],configured,sourceStatus:{pixiv?,kemono?}}`；手机端应据此动态显示来源和状态（不写死来源列表） |
| POST | `/api/subscriptions/parse` | `[桌面基线]` `{input:string}`（兼容 `url`/`target`）→ `{ok:true,source,sourceName,displayName,target,userId,service?,serviceName?,capabilities}`；失败 400 标准 `error` + `ok:false,errorCode,service?`；不访问上游、不创建订阅 |
| GET | `/api/subscriptions` | `[桌面基线]` `{schema:1,readonly:false,total,items:Subscription[],sourceStatus}`；返回当前 Profile 全部订阅（不含隐藏/虚拟收藏订阅） |
| POST | `/api/subscriptions` | `[桌面基线]` 创建：`{source:"pixiv"|"kemono", target, name?}`，或 `{source, service, userId, name?}`，或 `{input}`/`{url}` 自动解析（旧调用纯数字默认 Pixiv）→ `201 {subscription:Subscription}`；重复 `409 already_subscribed`（顶层 `existingId`） |
| GET | `/api/subscriptions/:id` | `[桌面基线]` `{subscription:Subscription}` |
| PATCH | `/api/subscriptions/:id` | `[桌面基线]` `{name?, enabled?, intervalMin?}`（`intervalMin` 5..10080；名≤40字符）→ `{subscription:Subscription}` |
| DELETE | `/api/subscriptions/:id` | `[桌面基线]` `{deleted:true,id}`；不删除已保存到壁纸库的 Work/文件 |
| POST | `/api/subscriptions/:id/sync` | `[桌面基线]` 立即同步 → `{ok:true,subscription,syncedAt,total,added,removed,truncated,skipped?}`；同步失败返回上游错误（缓存与 lastError 按服务端语义更新） |
| GET | `/api/subscriptions/:id/works` | `[桌面基线]` 参数 `page`(≥1), `pageSize` 或 `size`(1..50，默认24), `q` 或 `query`(≤100字符，匹配 title/author/tags/sourceId), `hideR18=1`, `refresh=1`。返回 `WorksPage`；缓存缺失且启用会同步；TTL 到期且已有普通缓存时立即返回旧缓存（`stale:true,error:null`）并后台同步；显式 `refresh=1` 等待同步；站点迁移/旧缓存结构仍同步等待；禁用且无缓存 `409 subscription_disabled`。分页/搜索都在服务端缓存上过滤后切片 |
| POST | `/api/subscriptions/:id/works/:sourceId/like` | `[桌面基线]` 保存到服务器壁纸库。Body `{allowR18?:boolean, force?:boolean}`，或 Header `X-Allow-R18: 1`；`force` 也可 query `?force=1` 用于已保存旧作品补全图包。返回 `200` 已保存或 `202` 异步排队（含 `jobId`、`job`、`progress`、`cancelable` 语义）；重复/已保存返回 `alreadySaved:true`（幂等） |
| DELETE | `/api/subscriptions/:id/works/:sourceId/save` | `[桌面基线]` 取消喜欢并清除落盘 Work（有活动任务先取消；`?keepBookmark=1` 保留远端 Pixiv 收藏）→ 结果对象（含删除/清理结果） |

> 作品原图页预览不是 API JSON 路由，而是媒体端点 `GET /previews/:subscriptionId/:sourceId/:pageIndex`（见 §4.3；不落盘壁纸库）。

**R-18 门控（必须遵守）**：列表默认返回 R-18 元数据（`isR18:true`），但不会自动下载/显示封面；请求 R-18 缩略图/预览必须显式加 `includeR18=1`（或用 `X-Include-R18: 1`）；保存 R-18 作品必须显式传 `allowR18:true`（或 `X-Allow-R18: 1`）——应由用户主动“显示/保存”动作触发，手机端建议有本地开关并明确提示。R-18 判断以服务端返回标记为准，不在客户端自行猜测。

**保存任务状态机**：`like` 首次返回 200（`saved:true`/`alreadySaved:true`）或 202（排队/已有任务 `jobId`）；202 后轮询 `/api/works-save-jobs/:jobId`，`status` 从 `queued → running → done|failed|canceled`。`progress.phase`：`pages`（直出页）→`archive_download`（字节 `doneBytes/totalBytes`）→`archive_extract`（处理 zip 图片，`done/total`）→`finalizing`（写入壁纸库）→ `done`（终态看 `status`，不是 phase）。成功后可重新拉 `works` 和 `/api/export`/`/api/health` 刷新库状态。图包作品注意 `hasArchives/archiveCount/archiveNames/archivesIncluded/needsArchiveRepair/archiveIncluded` 字段；旧作品缺少图包标记时可 `force=1` 补全。

### 4.6 保存任务与队列（控制/轮询）

| 方法 | 路径 | 请求 / 响应 |
|---|---|---|
| GET | `/api/works-save-jobs/:jobId` | `SaveJob`；不存在 `404 job_not_found`（details 可能带 `lost:true`，表示服务重启后旧任务记录丢失；客户端应提示重试） |
| POST | `/api/works-save-jobs/:jobId/cancel` | 取消 queued 立即生效，running 请求 abort（返回 `{job,canceling:true}` 后轮询至 `canceled`）；已完成/失败 `409 job_not_cancelable`；已取消幂等 `alreadyCanceled:true` |
| POST | `/api/works-save-jobs/:jobId/priority` | `{move:"top"|"up"}`（兼容 `{top:true}`）；仅 queued 可调；返回 `{jobId,queuePosition,job}`；非 queued `409 job_not_queued` |
| GET | `/api/works-save-queue` | `QueueSnapshot`：`items` 运行+等待、`activeJobId`、`runningCount/queuedCount/pendingCount/maxQueue`、`recent` 失败/取消最多10条 |
| POST | `/api/works-save-queue/cancel-all` | `{includeRunning?:boolean}`（默认最好只取消 queued；includeRunning=true 也取消运行中但未进入提交窗口的任务）→ `{canceled,...QueueSnapshot}` |

### 4.7 Pixiv 账号（当前 Profile 上下文；`/api/sources/pixiv/*`）

| 方法 | 路径 | 请求 / 响应 |
|---|---|---|
| GET | `/api/sources/pixiv/auth/status` | `PixivAuthStatus` |
| POST | `/api/sources/pixiv/auth/login/start` | 无 body → `{loginUrl,state,expiresInSeconds}`；手机端在浏览器/WebView 打开 `loginUrl`，完成后取回调地址或 `code` |
| POST | `/api/sources/pixiv/auth/exchange` | `{codeOrUrl?:string, code?:string, state?:string}`（优先 `code`；`codeOrUrl` 可为完整回调/`pixiv://` 链接；state 必须使用 start 返回的本次内存 state，一次性、有 TTL）→ `PixivAuthStatus`（成功后服务端自动开启后台关注同步） |
| POST | `/api/sources/pixiv/auth/token` | `{refreshToken:string}` 或 `{refresh_token}`，高级 fallback；返回 `PixivAuthStatus` |
| POST | `/api/sources/pixiv/auth/logout` | 返回 `PixivAuthStatus`（清理服务端该 Profile OAuth 登录状态；不影响已保存壁纸/订阅） |
| GET | `/api/sources/pixiv/settings` | `PixivSettings`（含 `autoSync`） |
| PUT | `/api/sources/pixiv/settings` | 部分字段：`{followSync?, followVisibility?:"public"|"private", bookmarkVisibility?, syncBookmarks?}` → `PixivSettings`（含 `autoSync`）；`firstImportDone` 由服务端维护 |
| GET | `/api/sources/pixiv/following?refresh=1` | `PixivFollowingPage`；`refresh=1` 强制重新拉取，平时用缓存；列表项带 `subscribed/subscriptionId/...` |
| POST | `/api/sources/pixiv/following/import` | `{all:true}` 或 `{userIds:string[], refresh?:boolean}` → `{created,skipped,enabled,subscriptions:Subscription[],settings:PixivSettings}`；只允许当前关注列表中的用户；关注列表被截断 `truncated` 时返回 `502 upstream_truncated` |
| POST | `/api/sources/pixiv/following/sync` | 立即按关注列表同步订阅（自动创建/启用/停用保留，不删数据）→ `{created,disabled,enabled,unchanged,truncated?}`；可能耗时，给长超时 |
| POST | `/api/sources/pixiv/users/:userId/follow` | `{visibility?:"public"|"private"}` → `{following:true,subscribed:true,subscriptionId,userId,visibility,created}` |
| POST | `/api/sources/pixiv/users/:userId/unfollow` | → `{following:false,subscribed:false,subscriptionId,userId}`；外部取关会停用对应订阅并保留文件 |
| GET | `/api/sources/pixiv/bookmarks` | 参数 `refresh=1&page=&size=&cursor=`（≤50；`cursor` 为服务端 offset 游标；`page` 与 `cursor` 二选一/按服务端约定）→ `PixivBookmarksPage`；缓存 TTL 到期自动刷新；`localOnly` 条目表示本地已保存但远端书签已无（可重试收藏同步） |
| POST | `/api/sources/pixiv/bookmarks/:illustId/save` | 保存该收藏到壁纸库（与 like 一致的 job/queue/落盘流程）；`200` 已保存或 `202` 异步；R-18 需用户显式动作/服务端策略 |
| POST | `/api/sources/pixiv/favorite-sync/retry` | `{illustId?:string}`（省略=全部可重试项）→ `{ok:boolean,retried:number,results:[{illustId,favoriteSync?}]}`；返回 `ok` 表示所有重试成功 |

**Pixiv 登录提示**：OAuth code/state 是短时/一次性凭据，不要写日志、不要上传第三方；`loginUrl` 打开后若停在 `pixiv://` 回调页，用户复制完整回调地址回 App 提交 `codeOrUrl` 是桌面端既有流程，手机端可用自定义 scheme/WebView 捕获回调后同样提交 `exchange`。

### 4.8 服务端全局出网代理（可选高级设置，不是手机本地代理）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/network-settings` | 安全视图（不含密码/完整含密码 URL）：`{schema,enabled,scheme,host,port,username,hasPassword,passwordSet,noProxy,proxyUrlMasked,configured,updatedAt,source}` |
| PUT | `/api/network-settings` | `{enabled, proxyUrl}` 或 `{enabled,scheme,host,port,username?,password?,clearPassword?,noProxy?}` → 保存到服务端并立即生效（0600 文件）；属于**服务端出网代理**，所有 Profile 共用，不代理手机浏览器 |
| POST | `/api/network-settings/test` | 可传草稿或空 body 使用已存配置；返回 `{ok,viaProxy,ms,errorCode?,error?}`（网络/目标失败也可能 HTTP 200 + ok:false；草稿校验错误 400） |

### 4.9 其他只读接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/candidates?page=&size=` | 服务端只读候选占位（目前通常为空）；手机端可不做 |
| GET | `/api/preferences` | 服务端只读偏好/喜欢记录（含 `kind:"like"`）；手机端保存状态以 `works`/`wallpapers` 返回为准，不必依赖此接口 |

---

## 5. 典型交互流程（手机端可直接照此实现）

### 5.1 首次启动 / 连接服务器
1. 用户输入 BaseURL（+ 可选 AUTH_TOKEN）→ 规范化 → `GET /api/health` 测连通（可先带旧 `X-Profile`；404 时用 `default` 重试）。
2. 成功后 `GET /api/profiles`，确定 `activeProfileId`（本地保存值有效则保留，否则 `default`）。
3. 本地保存 `baseUrl`（+ token，安全存储）+ `activeProfileId`；后续所有请求自动注入。
4. 主页加载：`GET /api/wallpapers?page=1&size=...`（或桌面式 `GET /api/export`）；同时 `GET /api/health` 记录 `revision`。

### 5.2 切换 Profile
- 弹出 Profile 列表（来自 `GET /api/profiles`）选择后：
  - 更新本地 `activeProfileId`；
  - 清空/隔离该 Profile 之前的页面缓存、图片缓存 key、订阅/壁纸列表内存状态；
  - 重新请求 `GET /api/health`、`GET /api/wallpapers`、`GET /api/subscriptions` 等；
  - 媒体 URL 使用新 `profile=`。
- 不调用任何“切换 Profile”服务端接口（不存在）；不要复用旧 Profile 的 `workId` 索引状态。

### 5.3 浏览订阅 → 看作品 → 保存
1. 进入订阅页：`GET /api/sources`（状态/能力）+ `GET /api/subscriptions`（列表）。
2. 添加：输入链接/ID → 先 `POST /api/subscriptions/parse` 试解析并展示来源/目标确认 → `POST /api/subscriptions {source,target,name?}`；若 `409 already_subscribed` 提示并跳转 `existingId` 对应订阅。
3. 选中订阅：`GET /api/subscriptions/:id/works?page=1&pageSize=24&hideR18=1&q=...`；滚动加载下一页（保留 `hasMore`）；下拉刷新可 `refresh=1` 或 `POST /api/subscriptions/:id/sync`。
4. 图片灯箱：用 `thumbUrl`（自动包含 R-18 标记/服务端代理路径）看列表；进入作品详情/阅读可用 `/previews/:subId/:sourceId/:pageIndex?includeR18=1` 与 `pageCount` 加载原图页（只读预览，不保存到库）。
5. 点“喜欢/保存”：用户确认（R-18 时确认后传 `allowR18:true`）→ `POST /api/subscriptions/:id/works/:sourceId/like`；若 200 完成则刷新；若 202 保存 `jobId`，轮询 `GET /api/works-save-jobs/:jobId`，显示 `progress.phase/done(/bytes)`；支持取消/队列优先级/查看队列；终态为 `done` 时刷新当前 works + 壁纸库（health/export/list）。
6. 已保存 Work 需要补全图包：`POST .../like?force=1`（或 body `force:true`）→ 202 轮询 `repair:true` 任务；不要自动触发大量修复。
7. 取消喜欢/清除：`DELETE /api/subscriptions/:id/works/:sourceId/save`（或主库删除接口），确认后刷新 works/壁纸库。

### 5.4 Pixiv 账号（可选模块）
1. 进入账号页 `GET /api/sources/pixiv/auth/status`；未登录显示登录按钮。
2. `POST /api/sources/pixiv/auth/login/start` → 打开 `loginUrl` → 获取 `code`/回调地址 → `POST /api/sources/pixiv/auth/exchange {codeOrUrl, state}`；成功后 `status()` 变 `loggedIn:true`，服务端自动后台同步关注。
3. 关注页 `GET /api/sources/pixiv/following`（首次可能慢/大，带长超时）；同步/导入按需调用；`follow/unfollow` 做显式操作并提示会联动订阅。
4. 收藏页 `GET /api/sources/pixiv/bookmarks`；卡片显示 `thumbUrl`（R-18 按策略处理）；保存收藏走 `bookmarks/:illustId/save` 的 job 流程；失败项可 `favorite-sync/retry`。
5. 设置页 `GET/PUT /api/sources/pixiv/settings`；登出 `POST /api/sources/pixiv/auth/logout`。

### 5.5 壁纸库 & 播放列表
- 列表/搜索/筛选：`GET /api/wallpapers`（或 `/api/export`）；详情 `GET /api/wallpapers/:id`；下载/播放 `/files/...`；视频封面 `/covers/:id`。
- 播放列表：`GET /api/playlists`；编辑 `PATCH /api/playlists/:id`（时长格式 `mm:ss`/`hh:mm:ss`、随机布尔）；新建 `POST`；成员调整 `PUT /items`；展开播放 `GET /api/playlists/:id?expand=items`。
- 外部改动刷新：页面回前台或下拉时 `GET /api/health`，比较 `revision/libraryUpdatedAt` 变化后刷新 export/list/playlists。

---

## 6. 错误码与状态处理建议

| 类别 | code（常见） | 手机端处理 |
|---|---|---|
| 参数/解析 | `invalid_target`, `invalid_artwork_url`, `invalid_post_url`, `unsupported_service`, `unsupported_source`, `invalid_name`, `invalid_interval`, `invalid_work_id`, `invalid_query`, `invalid_body`, `invalid_settings`, `invalid_items`, `invalid_user_id`, `invalid_user_ids` | 表单行内提示；不重试 |
| 认证/权限 | `unauthorized`(401), `auth_required`, `r18_not_allowed`, `cloudflare_blocked`, `upstream_forbidden` | 跳登录/提示 R-18 解锁/检查服务端代理；`r18_not_allowed` 不自动重试带 R18 |
| 资源不存在/冲突 | `not_found`, `work_not_found`, `creator_not_found`, `wallpaper_not_found`, `playlist_not_found`, `job_not_found`, `profile_not_found`, `subscription_disabled`, `already_subscribed`（顶层 existingId）, `work_dir_conflict` | 404 回退空态/移除本地缓存；`already_subscribed` 导航已有 `existingId`；`job_not_found` 提示任务记录丢失可重试 |
| 业务/容量 | `too_many_pages`, `archive_too_large`, `archive_invalid`, `archive_unsupported`, `disk_full`, `save_queue_full`, `library_root_not_writable`, `no_library_root`, `library_root_missing`, `unsupported_work`, `subscription_disabled` | 保存/任务失败原因准确展示；队列满(429) 禁止重复点击；`disk_full` 提示清理空间；`supported:false` 的 Work 不显示保存按钮/不请求封面 |
| 限流/上游瞬态 | `rate_limited`(429), `upstream_timeout`(504), `upstream_unreachable`, `upstream_error`, `upstream_bad_response`, `upstream_gone`(410), `proxy_*` | 指数退避重试有限次数；显示上游/代理提示；保存任务错误可能出现在 `job.error.code`/`causeCode`，独立处理 |
| 任务/队列 | `job_not_cancelable`(409), `job_not_queued`(409), `job_canceled`, `job_not_found` | 刷新任务/队列；不要重复取消；已 done 的任务忽略取消请求 |
| Pixiv 账号 | `pixiv_auth_failed`, `pixiv_login_state_invalid`, `pixiv_login_expired`, `pixiv_refresh_unavailable`, `upstream_truncated` | 重新发起登录（state 一次性）；`pixiv_relogin_required`/`needsRelogin` 引导重新登录；`upstream_truncated` 稍后重试 |
| 服务端 | `internal_error`(500), `source_unavailable`(503), `method_not_allowed`(405), `payload_too_large`(413) | 通用错误态 + 重试；检查服务端版本/配置 |

**状态/空态要点**：`works.total=0` 区分缓存空/搜索无结果/同步失败；`stale:true` 保留旧列表并标同步错误；`hasMore` 驱动分页；`pageSize` 上限 50；`refresh=1` 才强制上游，避免频繁请求；`unfilteredTotal`/`r18Count`/`r18Hidden` 用于“隐藏 R-18”开关说明；`pageCount=0` 且 `hasArchives:true` 的 archive-only 作品允许保存但暂无封面；`thumbUrl=null` 时不请求图片；`pending:true` 占位卡片不能播放/打开详情。

---

## 7. 手机端实现建议与验收清单

### 7.1 状态/缓存
- 本地只持久化：服务器配置（`baseUrl`、可选 token、`activeProfileId`），以及可选的 `(baseUrl, profileId)` 维度的页面/图片缓存；Profile 切换必须使旧缓存失效或分 key。
- 列表接口支持“先显示旧缓存 → 后台刷新 → 更新 revision/health”；图片可缓存但需按 Profile 隔离、遵守服务端返回 URL 中的 `profile`/`includeR18`。
- 任务/队列：服务端是唯一真相；客户端只保留 `jobId` 与当前页面轮询，定时停止；切 Profile/离开页面取消轮询；任务恢复以 `GET /api/works-save-jobs` 的 404 `lost` 为准。

### 7.2 功能验收（给手机客户端 Agent 的最小交付）
1. **连接/Profile**：可输入并规范化地址、测试连接、显示服务器版本/壁纸数/播放列表数；可列举/创建/改名/删除/切换 Profile；重启保留上次服务器+Profile；切换后数据/媒体 Profile 完全隔离。
2. **壁纸库**：分页/搜索/类型/root 筛选正常；普通图、视频（封面/播放/Range 拖动）、多页 Work 详情与页面预览正常；`pending` 占位不崩；健康 revision 变化后可刷新。
3. **播放列表**：列表/新建/改名/时长/随机/成员顺序/删除/展开成员正常；播放控制（如手机端提供）按 `expand=items` 与 settings 工作。
4. **订阅**：来源列表动态显示；解析+添加+重复提示；列表/启停/改名/删除/同步；作品分页/搜索/隐藏 R18/揭示封面/原图预览；保存按钮及进度、排队、取消、补全图包、清理保存结果；错误码可读。
5. **Pixiv 账号（若实现）**：OAuth 登录/状态/登出；关注列表/同步/导入；关注/取关与订阅联动；收藏列表/保存/重试；长请求不误判超时；不泄露 OAuth code/token。
6. **无本地模式**：不出现本地扫描/本地文件绑定；所有壁纸/播放列表/订阅来自指定服务器；不直接访问上游。

### 7.3 安全与兼容性
- 不把 `AUTH_TOKEN`、Pixiv OAuth code/token、上游 URL 写日志/崩溃上报；截图/错误提示不回显签名查询串。
- 使用 HTTPS（反代/内网 VPN）并限制公网暴露；AUTH_TOKEN 开启时桌面客户端兼容性见 §2.3。
- 服务端版本以 `/api/health.version` 为准；客户端遇到未知字段忽略，不因新增字段崩溃。

---

## 8. 快速索引（按功能找接口）

- 连接/刷新：`GET /api/health`、`GET /api/export`、`POST /api/scan`
- Profile：`GET/POST /api/profiles`、`GET/PATCH/DELETE /api/profiles/:id`
- 壁纸：`GET /api/wallpapers`、`GET/DELETE /api/wallpapers/:id`、`POST /api/wallpapers/batch-delete`
- 媒体：`GET /files/:rootId/*`、`GET /covers/:id`、`GET /thumbs/:subId/:sourceId`、`GET /avatars/:subId`、`GET /previews/:subId/:sourceId/:page`、`GET /api/sources/pixiv/bookmarks/illusts/:id/thumb`
- 播放列表：`GET/POST /api/playlists`、`GET/PATCH/DELETE /api/playlists/:id`、`PUT /api/playlists/:id/items`
- 订阅：`GET /api/sources`、`POST /api/subscriptions/parse`、`GET/POST /api/subscriptions`、`GET/PATCH/DELETE /api/subscriptions/:id`、`POST /api/subscriptions/:id/sync`、`GET /api/subscriptions/:id/works`、`POST /api/subscriptions/:id/works/:sourceId/like`、`DELETE /api/subscriptions/:id/works/:sourceId/save`
- 保存任务/队列：`GET /api/works-save-jobs/:id`、`POST /api/works-save-jobs/:id/cancel`、`POST /api/works-save-jobs/:id/priority`、`GET /api/works-save-queue`、`POST /api/works-save-queue/cancel-all`
- Pixiv：`/api/sources/pixiv/auth/{status,login/start,exchange,token,logout}`、`/api/sources/pixiv/settings`、`/api/sources/pixiv/following`、`/api/sources/pixiv/following/{import,sync}`、`/api/sources/pixiv/users/:id/{follow,unfollow}`、`/api/sources/pixiv/bookmarks`、`/api/sources/pixiv/bookmarks/:id/save`、`/api/sources/pixiv/favorite-sync/retry`
- 可选管理：`GET/PUT /api/network-settings`、`POST /api/network-settings/test`、`GET/PUT /api/config`

---

## 9. 与桌面客户端远程模式的对应关系（交接说明）

- 桌面远程模式实际使用：`GET /api/export`（全量壁纸+播放列表）、`GET /api/health`（连接测试/库 revision）、`/api/profiles*`（Profile 管理）、`/api/playlists*`（新建/设置/删除）、`/api/sources`、`/api/subscriptions*`、`/api/works-save-*`、`/api/sources/pixiv/*`、`/api/wallpapers/batch-delete`/单删。手机端可按本文直接用服务端分页 API 替代桌面的一次性 export（大数据量更稳），但字段/状态语义与 export 一致。
- 桌面端本地模式（本地扫描、本地壁纸播放/切换、本地缓存/设置）**不在手机端范围**；手机端所有状态以 NAS 服务端为准。
- 字段/错误码以此文档与 `docs/contracts/*.md` 为准；如服务端后续新增来源或字段，按 `/api/sources` 的 `adapters` 和响应透传字段做向前兼容，不写死来源数量。
