// `/api/*` 路由器与处理函数。
//
// 约定：
//   - 所有响应体由 server.mjs 序列化，本模块只返回 `{status, payload}`；
//   - 业务错误统一抛 HttpError，由 server.mjs 转成 `{error:{code,message}}`；
//   - 壁纸索引常驻内存（扫描后重建），进程重启后由启动扫描重建。

import path from 'node:path';

import { HttpError, badRequest, notFound } from './errors.mjs';
import { normalizeItems, normalizeName, normalizeSettings } from './store.mjs';
import { scanAll } from './scanner.mjs';
import { CoverQueue, coverSummary } from './covers.mjs';
import { FEED_SCHEMA, FeedStore } from './feed-store.mjs';
import { listSources } from './sources/registry.mjs';

/** 服务端版本号；/api/health 与 /api/export 都会带上 */
export const VERSION = '1.0.0';

/** 支持的壁纸类型 */
const WALLPAPER_TYPES = new Set(['Img', 'Video', 'AnimatedImg', 'Work']);

/** 把 query 参数转成整数并夹在 [min,max] 内，非法值返回默认值 */
function toInt(value, fallback, min, max) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/** 深拷贝播放列表，防止外部改动内存对象 */
function clonePlaylist(playlist) {
  return {
    id: playlist.id,
    name: playlist.name,
    items: [...playlist.items],
    settings: { ...playlist.settings },
    createdAt: playlist.createdAt,
    updatedAt: playlist.updatedAt,
  };
}

/** 单条壁纸的拷贝：cover 与 Work 的 pages 都单独复制，防止外部改动内存对象 */
function cloneWallpaper(wallpaper) {
  const cloned = { ...wallpaper, cover: wallpaper.cover ? { ...wallpaper.cover } : null };
  if (Array.isArray(wallpaper.pages)) cloned.pages = wallpaper.pages.map((page) => ({ ...page }));
  return cloned;
}

export class Api {
  /**
   * @param {{store: import('./store.mjs').Store, feedStore?: import('./feed-store.mjs').FeedStore}} deps
   *   feedStore：每 profile 的占位存储（R33a 默认取 dataDir；33b 接入后可按 profile 注入/切换）。
   *   不传时按 store.dataDir 懒初始化一个默认 store（保持原有调用方式兼容）。
   */
  constructor({ store, feedStore = null }) {
    this.store = store;
    /** @type {import('./feed-store.mjs').FeedStore|null} */
    this.feedStore = feedStore;
    /** @type {import('./feed-store.mjs').FeedStore|null} 默认（无 profile 上下文）占位存储 */
    this._defaultFeedStore = null;
    this.state = {
      /** @type {Map<string, any>} id -> Wallpaper */
      wallpapers: new Map(),
      /** @type {any[]} 按 relPath 排序后的数组，分页直接切片 */
      list: [],
      /** 最近一次扫描结果 */
      lastScan: { at: null, scanned: 0, truncated: false, durationMs: 0 },
    };
    // 扫描串行化：并发触发时排队，避免两次扫描互相覆盖索引
    this._scanQueue = Promise.resolve();
    /** @type {CoverQueue|null} init() 之后可用（封面目录不可写时为 null） */
    this.covers = null;
  }

  /** 视频封面缓存目录：<DATA_DIR>/covers */
  get coversDir() {
    return path.join(this.store.dataDir, 'covers');
  }

  /** 初始化封面队列（建目录、清理上次残留的 .part.jpg）；只初始化一次 */
  async init() {
    if (!this.covers) {
      this.covers = new CoverQueue({
        coversDir: this.coversDir,
        warn: console.warn,
        log: console.log,
        onGenerated: (id) => this._applyCover(id),
      });
      await this.covers.init();
    }
    return this;
  }

  /**
   * 封面生成完成：同步更新内存索引，后续 /api 请求立刻带上 cover。
   * 索引在扫描时整体重建，所以这里只改当前 map 里仍存在的记录（list 与 map 共享同一批对象）。
   */
  _applyCover(id) {
    const wallpaper = this.state.wallpapers.get(id);
    if (!wallpaper || wallpaper.type !== 'Video' || wallpaper.cover) return;
    wallpaper.cover = coverSummary(id);
  }

  /** 串行执行一次全量扫描，返回 `{scanned, added, removed, durationMs, truncated}` */
  rescan() {
    this._scanQueue = this._scanQueue.then(() => this._doScan());
    return this._scanQueue;
  }

  async _doScan() {
    const startedAt = Date.now();
    const { items, truncated, warnings } = await scanAll(this.store.config.roots, {
      maxFiles: this.store.config.scan.maxFiles,
      ignoreDirs: this.store.config.scan.ignoreDirs,
    });

    // 一次 readdir 汇总磁盘上已有的封面，避免逐条 stat
    const coverIds = this.covers ? await this.covers.readCoverIds() : new Set();
    /** 扫描结果 + cover 字段；map 与 list 共享同一批对象，封面生成后只需改一处 */
    const records = items.map((item) => {
      // Work 的 cover 来自 work.json（/files 原图 URL），不能用视频封面的逻辑覆盖成 null
      if (item.type === 'Work') return { ...item, pages: Array.isArray(item.pages) ? item.pages.map((page) => ({ ...page })) : [] };
      return {
        ...item,
        cover: item.type === 'Video' && coverIds.has(item.id) ? coverSummary(item.id) : null,
      };
    });

    const previous = this.state.wallpapers;
    const next = new Map(records.map((record) => [record.id, record]));
    let added = 0;
    let removed = 0;
    for (const id of next.keys()) if (!previous.has(id)) added += 1;
    for (const id of previous.keys()) if (!next.has(id)) removed += 1;

    this.state.wallpapers = next;
    this.state.list = records.slice().sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const durationMs = Date.now() - startedAt;
    this.state.lastScan = { at: new Date().toISOString(), scanned: next.size, truncated, durationMs };

    // 视频且还没有封面的条目丢进后台队列；不 await 队列，API 立刻可服务
    if (this.covers) this._enqueueMissingCovers(records);

    for (const warning of warnings || []) {
      console.warn(`[scan] 跳过 ${warning.rootId ? `${warning.rootId}:` : ''}${warning.path}（${warning.error}）`);
    }
    if (truncated) console.warn(`[scan] 文件数达到上限 ${this.store.config.scan.maxFiles}，结果已截断`);

    return { scanned: next.size, added, removed, durationMs, truncated };
  }

  /** 把「视频且无封面」的条目转成 ffmpeg 任务入队（串行队列在后台消费） */
  _enqueueMissingCovers(records) {
    const rootPaths = new Map(this.store.config.roots.map((root) => [root.id, root.path]));
    const jobs = [];
    for (const record of records) {
      if (record.type !== 'Video' || record.cover) continue;
      const base = rootPaths.get(record.rootId);
      if (!base) continue;
      jobs.push({
        id: record.id,
        relPath: record.relPath,
        input: path.join(base, ...String(record.relPath).split('/')),
      });
    }
    const queued = this.covers.enqueueMany(jobs);
    if (queued > 0) console.log(`[covers] 已入队 ${queued} 个视频封面，串行后台生成`);
  }

  /** 把播放列表的 items（id 数组）展开成 Wallpaper 对象；缺失的成员跳过并计数 */
  _expandPlaylist(playlist) {
    const items = [];
    let missingCount = 0;
    for (const id of playlist.items) {
      const wallpaper = this.state.wallpapers.get(id);
      if (wallpaper) items.push(cloneWallpaper(wallpaper));
      else missingCount += 1;
    }
    const expanded = { ...clonePlaylist(playlist), items };
    if (missingCount > 0) expanded.missingCount = missingCount;
    return expanded;
  }

  /**
   * 处理一个 /api 请求。
   * @param {string} method
   * @param {string} pathname 已经过 URL 解码、形如 `/playlists/pl_xxxx`
   * @param {URLSearchParams} query
   * @param {any} body 已解析的 JSON（GET/DELETE 为 undefined）
   * @returns {Promise<{status:number, payload:any}>}
   */
  async handle(method, pathname, query, body) {
    const seg = pathname.split('/').filter((part) => part.length > 0);
    const route = `/${seg[0] || ''}`;

    // GET /api/health
    if (route === '/health' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      return {
        status: 200,
        payload: {
          ok: true,
          version: VERSION,
          time: new Date().toISOString(),
          roots: this.store.config.roots.map((root) => ({ id: root.id, label: root.label, path: root.path })),
          wallpaperCount: this.state.wallpapers.size,
          playlistCount: this.store.playlists.length,
        },
      };
    }

    // GET/PUT /api/config
    if (route === '/config' && seg.length === 1) {
      this._requireMethod(method, ['GET', 'PUT']);
      if (method === 'GET') return { status: 200, payload: this.store.config };
      const next = await this.store.updateConfig(body);
      // roots 可能变了，配置写入成功后立刻重扫，让索引与新配置一致
      if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'roots')) {
        await this.rescan();
      }
      return { status: 200, payload: next };
    }

    // POST /api/scan
    if (route === '/scan' && seg.length === 1) {
      this._requireMethod(method, ['POST']);
      const result = await this.rescan();
      return { status: 200, payload: result };
    }

    // GET /api/wallpapers?q=&type=&root=&page=&size=
    if (route === '/wallpapers' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      return { status: 200, payload: this._listWallpapers(query) };
    }

    // GET /api/wallpapers/:id
    if (route === '/wallpapers' && seg.length === 2) {
      this._requireMethod(method, ['GET']);
      const wallpaper = this.state.wallpapers.get(seg[1]);
      if (!wallpaper) throw notFound('wallpaper_not_found', `没有 id 为 ${seg[1]} 的壁纸`);
      return { status: 200, payload: cloneWallpaper(wallpaper) };
    }

    // /api/playlists
    if (route === '/playlists' && seg.length === 1) {
      this._requireMethod(method, ['GET', 'POST']);
      if (method === 'GET') {
        return { status: 200, payload: this.store.playlists.map(clonePlaylist) };
      }
      const name = normalizeName(body?.name);
      const items = body?.items === undefined ? [] : normalizeItems(body.items);
      const playlist = await this.store.createPlaylist({ name, items });
      return { status: 201, payload: clonePlaylist(playlist) };
    }

    // /api/playlists/:id 与 /api/playlists/:id/items
    if (route === '/playlists' && (seg.length === 2 || seg.length === 3)) {
      const id = seg[1];
      if (seg.length === 3) {
        if (seg[2] !== 'items') throw notFound('not_found', `未知路径：${pathname}`);
        this._requireMethod(method, ['PUT']);
        const items = normalizeItems(body?.items);
        const playlist = await this.store.setPlaylistItems(id, items);
        if (!playlist) throw notFound('playlist_not_found', `没有 id 为 ${id} 的播放列表`);
        return { status: 200, payload: clonePlaylist(playlist) };
      }
      this._requireMethod(method, ['GET', 'PATCH', 'DELETE']);
      const playlist = this.store.getPlaylist(id);
      if (!playlist) throw notFound('playlist_not_found', `没有 id 为 ${id} 的播放列表`);
      if (method === 'DELETE') {
        await this.store.deletePlaylist(id);
        return { status: 200, payload: { ok: true } };
      }
      if (method === 'GET') {
        const expand = String(query.get('expand') || '').trim();
        return { status: 200, payload: expand === 'items' ? this._expandPlaylist(playlist) : clonePlaylist(playlist) };
      }
      // PATCH：只允许改名与改设置
      const patch = body && typeof body === 'object' ? body : {};
      if (patch.name === undefined && patch.settings === undefined) {
        throw badRequest('invalid_body', 'PATCH 至少需要 name 或 settings 之一');
      }
      const name = patch.name === undefined ? undefined : normalizeName(patch.name);
      // partial：只把用户给出的字段交给 store 合并，避免「只改时长」冲掉 shuffle
      const settings =
        patch.settings === undefined ? undefined : normalizeSettings(patch.settings, { strict: true, partial: true });
      if (name === undefined && Object.keys(settings || {}).length === 0) {
        throw badRequest('invalid_settings', 'settings 至少需要 duration 或 shuffle 之一');
      }
      const updated = await this.store.updatePlaylist(id, { name, settings });
      return { status: 200, payload: clonePlaylist(updated) };
    }

    // ---------------------------------------------------------------- R33a 订阅预埋（只读占位）
    // GET /api/sources：空适配器注册表 + 每 profile 的 sources 配置（33a 恒为空）
    if (route === '/sources') {
      this._requireFeedReadOnly(method);
      if (seg.length !== 1) throw notFound('not_found', `未知 API：${method} /api${pathname}`);
      const feed = await this._feed();
      return {
        status: 200,
        payload: {
          schema: FEED_SCHEMA,
          readonly: true,
          adapters: listSources(),
          configured: feed.snapshot('sources'),
        },
      };
    }

    // GET /api/subscriptions 与 GET /api/subscriptions/:id
    if (route === '/subscriptions') {
      this._requireFeedReadOnly(method);
      if (seg.length > 2) throw notFound('not_found', `未知 API：${method} /api${pathname}`);
      const feed = await this._feed();
      const items = feed.snapshot('subscriptions');
      if (seg.length === 2) {
        const item = items.find((entry) => entry && entry.id === seg[1]);
        if (!item) throw notFound('not_found', `没有 id 为 ${seg[1]} 的订阅`);
        return { status: 200, payload: item };
      }
      return {
        status: 200,
        payload: { schema: FEED_SCHEMA, readonly: true, total: items.length, items },
      };
    }

    // GET /api/candidates?page=&size=：只读透出；无数据时 items 恒空（不造假候选/不实现 verdict 过滤）
    if (route === '/candidates') {
      this._requireFeedReadOnly(method);
      if (seg.length !== 1) throw notFound('not_found', `未知 API：${method} /api${pathname}`);
      const feed = await this._feed();
      const items = feed.snapshot('candidates');
      const page = toInt(query.get('page'), 1, 1, Number.MAX_SAFE_INTEGER);
      const size = toInt(query.get('size'), 50, 1, 200);
      const start = (page - 1) * size;
      return {
        status: 200,
        payload: {
          schema: FEED_SCHEMA,
          readonly: true,
          total: items.length,
          page,
          size,
          items: items.slice(start, start + size),
        },
      };
    }

    // GET /api/preferences：只读占位（用户反馈/嵌入缓存为空）
    if (route === '/preferences') {
      this._requireFeedReadOnly(method);
      if (seg.length !== 1) throw notFound('not_found', `未知 API：${method} /api${pathname}`);
      const feed = await this._feed();
      const items = feed.snapshot('preferences');
      return {
        status: 200,
        payload: { schema: FEED_SCHEMA, readonly: true, total: items.length, items },
      };
    }

    // GET /api/export：客户端一次拉全量
    if (route === '/export' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      return {
        status: 200,
        payload: {
          version: VERSION,
          serverTime: new Date().toISOString(),
          wallpapers: this.state.list.map(cloneWallpaper),
          playlists: this.store.playlists.map(clonePlaylist),
        },
      };
    }

    throw notFound('not_found', `未知 API：${method} /api${pathname}`);
  }

  /** 壁纸分页/筛选/搜索 */
  _listWallpapers(query) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const rootId = String(query.get('root') || '').trim();
    const typeParam = String(query.get('type') || '').trim();
    const types = typeParam ? typeParam.split(',').map((item) => item.trim()).filter(Boolean) : [];

    for (const type of types) {
      if (!WALLPAPER_TYPES.has(type)) {
        throw badRequest('invalid_query', `未知类型：${type}（可选 Img/Video/AnimatedImg/Work）`);
      }
    }
    if (rootId && !this.store.config.roots.some((root) => root.id === rootId)) {
      throw badRequest('invalid_query', `未知 root：${rootId}`);
    }

    let list = this.state.list;
    if (rootId) list = list.filter((item) => item.rootId === rootId);
    if (types.length > 0) list = list.filter((item) => types.includes(item.type));
    if (q) {
      // 普通壁纸匹配 name/relPath；Work 另外用 title/author/sourceId（author 可为 null）
      list = list.filter((item) =>
        [item.name, item.title, item.author, item.sourceId, item.relPath].some(
          (field) => String(field || '').toLowerCase().includes(q),
        ),
      );
    }

    const page = toInt(query.get('page'), 1, 1, Number.MAX_SAFE_INTEGER);
    const size = toInt(query.get('size'), 50, 1, 200);
    const start = (page - 1) * size;
    return {
      total: list.length,
      page,
      size,
      items: list.slice(start, start + size).map(cloneWallpaper),
    };
  }

  /**
   * R33a 占位存储（sources/subscriptions/candidates/preferences）的当前 store。
   * 33a：无 profile 上下文 → 用默认 store（dataDir，按需懒初始化空占位文件）；
   * 33b 接入 profile 后：由上层注入 feedStore 或按 profile 上下文替换本方法。
   */
  async _feed() {
    const feed = this.feedStore || (this._defaultFeedStore ??= new FeedStore({ dataDir: this.store.dataDir }));
    await feed.init();
    return feed;
  }

  /**
   * 占位接口只读闸门：POST/PUT/PATCH/DELETE 一律 501 not_implemented（不写文件、不伪造成功）；
   * 其它非 GET 方法按 405 处理。
   */
  _requireFeedReadOnly(method) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw new HttpError(
        501,
        'not_implemented',
        '来源/订阅/候选/偏好占位接口当前为只读预埋（R33a），暂不支持写入、抓取、下载或凭证管理',
      );
    }
    this._requireMethod(method, ['GET']);
  }

  /** 方法不匹配时抛 405（附带 Allow 头的语义由 server.mjs 决定，这里只给错误体） */
  _requireMethod(method, allowed) {
    if (!allowed.includes(method)) {
      throw new HttpError(405, 'method_not_allowed', `${method} 不被支持，允许：${allowed.join(', ')}`);
    }
  }
}
