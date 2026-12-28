// `/api/*` 路由器与处理函数（R33b：多 profile 运行时）。
//
// 约定：
//   - 所有响应体由 server.mjs 序列化，本模块只返回 `{status, payload}`；
//   - 业务错误统一抛 HttpError，由 server.mjs 转成 `{error:{code,message}}`；
//   - 每个 profile 有独立 runtime：配置/播放列表（Store）、占位存储（FeedStore）、
//     壁纸索引/扫描队列、封面队列（profiles/<id>/covers）；
//   - 启动只加载/扫描 default；其它 profile 首次请求时惰性加载并在需要时扫描；
//   - `/api/profiles*` 是 registry 管理，不使用 profile 上下文；其它 API 由 server.mjs
//     解析 X-Profile / ?profile= 后传入 profileId（未指定 = default）。

import fsp from 'node:fs/promises';
import path from 'node:path';

import { HttpError, badRequest, notFound } from './errors.mjs';
import { normalizeItems, normalizeName, normalizeSettings, mergeConfig, Store } from './store.mjs';
import { scanAll } from './scanner.mjs';
import { CoverQueue, coverSummary } from './covers.mjs';
import { FEED_SCHEMA, FeedStore } from './feed-store.mjs';
import { listSources } from './sources/registry.mjs';
import { SubscriptionService } from './subscriptions.mjs';
import { PixivAuthService } from './sources/pixiv-auth.mjs';
import { PixivAppClient } from './sources/pixiv-app.mjs';
import { PixivAccountService } from './sources/pixiv-account.mjs';
import { publicNetworkSettingsView, updateNetworkSettings, buildSettingsFromInput, getProxyConfig } from './network-settings.mjs';
import { testProxyConnection } from './http-client.mjs';
import {
  DEFAULT_PROFILE_ID,
  validateProfileId,
  toProfileView,
} from './profiles.mjs';

/** 服务端版本号；/api/health 与 /api/export 都会带上 */
export const VERSION = '1.0.0';

/** 代理连通性测试目标（仅 env 覆盖，默认 Kemono 443；mock 测试可设 127.0.0.1:port） */
function parseProxyTestTarget(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { host: 'www.kemono.cr', port: 443 };
  const m = /^(?:https?:\/\/)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(text);
  if (!m) return { host: 'www.kemono.cr', port: 443 };
  const host = m[1].replace(/^\[|\]$/g, '');
  const port = m[2] ? Number.parseInt(m[2], 10) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { host: 'www.kemono.cr', port: 443 };
  return { host, port };
}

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

/** 简单异步串行队列（互斥：按提交顺序执行；前一个失败不阻塞后一个） */
class SerialQueue {
  constructor() {
    this._tail = Promise.resolve();
  }

  run(fn) {
    const run = this._tail.then(fn, fn);
    this._tail = run.catch(() => {});
    return run;
  }
}

/**
 * 单个 profile 的运行时：独立配置/播放列表/占位存储/扫描索引/封面队列。
 * 不跨 profile 共享任何可变状态；删除 profile 时 `removed=true` 并释放封面队列。
 */
class ProfileRuntime {
  /**
   * @param {Api} api
   * @param {{id:string,name:string}} profile
   */
  constructor(api, profile) {
    this.api = api;
    this.profileId = profile.id;
    this.removed = false;
    this.scanned = false;
    this.lock = new SerialQueue();
    /** @type {Store|null} */
    this.store = null;
    /** @type {FeedStore|null} */
    this.feedStore = null;
    /** @type {CoverQueue|null} */
    this.covers = null;
    this.coversDir = '';
    /** @type {SubscriptionService|null} */
    this.subscriptions = null;
    this.profileDir = '';
    this.pixivAuth = null; this.pixivApp = null; this.pixivAccount = null;
    this.state = {
      /** @type {Map<string, any>} id -> Wallpaper */
      wallpapers: new Map(),
      /** @type {any[]} 按 relPath 排序后的数组，分页直接切片 */
      list: [],
      lastScan: { at: null, scanned: 0, truncated: false, durationMs: 0 },
      /** R59：轻量库版本——仅索引真实发生 add/remove/update（内容/页数/大小/标题等变化）时单调 +1；空/重复 rescan 不递增；每 profile 独立 */
      revision: 0,
      libraryUpdatedAt: null,
    };
    this.lastScanResult = null;
    this.ready = null;
  }

  /** 加载 profile 数据（目录必须已存在；不自动创建 profile 目录） */
  async init() {
    const dir = this.api.registry.profileDirPath(this.profileId);
    this.profileDir = dir;
    let stat = null;
    try {
      stat = await fsp.stat(dir);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isDirectory()) {
      throw new HttpError(500, 'profile_load_failed', `profile ${this.profileId} 的数据目录不存在或不可读，请检查服务端数据目录`);
    }
    const tag = `[profile=${this.profileId}]`;
    this.store = new Store({
      dataDir: dir,
      profile: true,
      emptyRoots: this.profileId !== DEFAULT_PROFILE_ID,
      warn: (msg) => console.warn(`${tag} ${msg}`),
    });
    await this.store.init();
    this.feedStore = new FeedStore({ dataDir: dir, warn: (msg) => console.warn(`${tag} ${msg}`) });
    await this.feedStore.init();
    this.coversDir = path.join(dir, 'covers');
    try {
      this.covers = new CoverQueue({
        coversDir: this.coversDir,
        warn: (msg) => console.warn(`${tag} ${msg}`),
        log: (msg) => console.log(`${tag} ${msg}`),
        onGenerated: (id) => this.api._applyCover(this, id),
      });
      await this.covers.init();
    } catch (err) {
      // 封面目录不可写只降级（不生成封面），不影响该 profile 的其它接口
      this.covers = null;
      console.warn(`${tag} 封面目录初始化失败，本次不生成视频封面：${err.message}`);
    }
    // 多来源订阅服务（每 profile 独立缓存/任务队列/落盘目标；适配器来自 registry）
    if (this.api.sourceAdapters && this.api.sourceAdapters.size > 0) {
      this.subscriptions = new SubscriptionService({
        api: this.api,
        runtime: this,
        adapters: this.api.sourceAdapters,
        warn: (msg) => console.warn(`${tag} ${msg}`),
      });
      await this.subscriptions.init();
      // R61.2：每 Profile Pixiv OAuth 账号层 + App API + 关注/收藏/收藏同步（独立文件/缓存/token）
      if (this.api.sourceAdapters && this.api.sourceAdapters.get('pixiv')) {
        this.pixivAuth = new PixivAuthService({ profileDir: dir, env: process.env, warn: (msg) => console.warn(`${tag} ${msg}`), baseDataDir: this.api.registry.dataDir || '' });
        await this.pixivAuth.init();
        this.pixivApp = new PixivAppClient({ auth: this.pixivAuth, env: process.env, warn: (msg) => console.warn(`${tag} ${msg}`) });
        this.pixivAccount = new PixivAccountService({ runtime: this, api: this.api, auth: this.pixivAuth, app: this.pixivApp, subscriptions: this.subscriptions, adapter: this.api.sourceAdapters.get('pixiv'), env: process.env, warn: (msg) => console.warn(`${tag} ${msg}`) });
        await this.pixivAccount.init();
        // R61.7：当前 Profile 订阅使用运行时 Pixiv 适配器（OAuth App API 作者作品/详情；未登录回退旧 Web）
        const basePixivAdapter = this.api.sourceAdapters.get('pixiv');
        if (basePixivAdapter && typeof this.pixivAccount.createSubscriptionAdapter === 'function') {
          this.subscriptions.adapters = new Map(this.subscriptions.adapters); // 每 Profile 独立 map，避免覆盖其它 Profile 的共享适配器
          this.subscriptions.adapters.set('pixiv', this.pixivAccount.createSubscriptionAdapter(basePixivAdapter));
        }
      }
    }
  }
}

export class Api {
  /** @param {{registry: import('./profiles.mjs').ProfileRegistry, pixivAdapter?: any, sourceAdapters?: Map<string,any>|Record<string,any>|null}} deps */
  constructor({ registry, pixivAdapter = null, sourceAdapters = null }) {
    if (!registry) throw new TypeError('Api 需要 registry（ProfileRegistry）');
    this.registry = registry;
    if (sourceAdapters instanceof Map) this.sourceAdapters = sourceAdapters;
    else {
      this.sourceAdapters = new Map(Object.entries(sourceAdapters || {}));
      if (pixivAdapter && !this.sourceAdapters.has('pixiv')) this.sourceAdapters.set('pixiv', pixivAdapter);
    }
    this.pixivAdapter = this.sourceAdapters.get('pixiv') || pixivAdapter || null;
    /** @type {Map<string, ProfileRuntime>} */
    this.runtimes = new Map();
    /** registry CRUD 串行队列 */
    this._crudQueue = new SerialQueue();
  }

  /** 启动：只加载/扫描 default（其它 profile 在首次请求时惰性加载） */
  async init() {
    const runtime = await this._runtime(DEFAULT_PROFILE_ID);
    await this.ensureScanned(runtime);
    return runtime.lastScanResult;
  }

  /**
   * 取/懒加载 profile runtime。
   * - 非法格式 400 invalid_profile；注册表不存在 404 profile_not_found；
   * - 目录缺失/加载失败 500 profile_load_failed（不自动建错文件，下次请求可重试）。
   * @param {string} profileId
   */
  async _runtime(profileId) {
    validateProfileId(profileId);
    const profile = this.registry.getProfile(profileId);
    if (!profile) throw notFound('profile_not_found', `没有 id 为 ${profileId} 的 profile`);
    let runtime = this.runtimes.get(profileId);
    if (!runtime) {
      runtime = new ProfileRuntime(this, profile);
      this.runtimes.set(profileId, runtime);
      const startedAt = Date.now();
      runtime.ready = runtime.lock.run(async () => {
        await runtime.init();
        console.log(`[profile] 已加载 profile=${profileId}（${Date.now() - startedAt}ms）`);
      });
      // 加载失败：从运行时表移除，下次请求可重试；错误传给当前等待者
      runtime.ready.catch(() => {
        if (this.runtimes.get(profileId) === runtime) this.runtimes.delete(profileId);
      });
    }
    if (runtime.removed) throw notFound('profile_not_found', `没有 id 为 ${profileId} 的 profile`);
    await runtime.ready;
    if (runtime.removed || !this.registry.getProfile(profileId)) {
      throw notFound('profile_not_found', `没有 id 为 ${profileId} 的 profile`);
    }
    return runtime;
  }

  /** 在 profile 锁内执行写操作；profile 已开始删除/已不存在时返回 404（不写回已删目录） */
  _mutate(runtime, fn) {
    return runtime.lock.run(async () => {
      if (runtime.removed || !this.registry.getProfile(runtime.profileId)) {
        throw notFound('profile_not_found', `没有 id 为 ${runtime.profileId} 的 profile`);
      }
      return fn();
    });
  }

  /** 响应里的 profile 信息（名称取注册表当前值，改名后立即生效） */
  _profileInfo(profileId) {
    const profile = this.registry.getProfile(profileId);
    return profile ? { id: profile.id, name: profile.name } : { id: profileId, name: profileId };
  }

  /** 确保 profile 已首次扫描（串行；重复请求不重扫） */
  async ensureScanned(runtime) {
    if (runtime.scanned && !runtime.removed) return runtime;
    await runtime.lock.run(async () => {
      if (runtime.removed) throw notFound('profile_not_found', `没有 id 为 ${runtime.profileId} 的 profile`);
      if (runtime.scanned) return;
      const result = await this._scanRuntime(runtime);
      runtime.scanned = true;
      runtime.lastScanResult = result;
      if (!runtime.removed) {
        console.log(
          `[profile] profile=${runtime.profileId} 首次扫描完成：${result.scanned} 项，耗时 ${result.durationMs}ms${result.truncated ? '（达到上限已截断）' : ''}`,
        );
      }
    });
    if (runtime.removed) throw notFound('profile_not_found', `没有 id 为 ${runtime.profileId} 的 profile`);
    return runtime;
  }

  /** 强制重扫指定 profile（只影响该 profile 的索引；串行化） */
  rescan(runtime) {
    return runtime.lock.run(async () => {
      if (runtime.removed) throw notFound('profile_not_found', `没有 id 为 ${runtime.profileId} 的 profile`);
      const result = await this._scanRuntime(runtime);
      runtime.scanned = true;
      runtime.lastScanResult = result;
      return result;
    });
  }

  /** 扫描单个 profile 并更新其 runtime 索引（调用方持 runtime.lock） */
  async _scanRuntime(runtime) {
    const startedAt = Date.now();
    const config = runtime.store.config;
    const { items, truncated, warnings } = await scanAll(config.roots, {
      maxFiles: config.scan.maxFiles,
      ignoreDirs: config.scan.ignoreDirs,
    });
    if (runtime.removed) throw notFound('profile_not_found', `没有 id 为 ${runtime.profileId} 的 profile`);

    const coverIds = runtime.covers ? await runtime.covers.readCoverIds() : new Set();
    const records = items.map((item) => {
      // Work 的 cover 来自 work.json（/files 原图 URL），不能用视频封面的逻辑覆盖成 null
      if (item.type === 'Work') {
        return { ...item, pages: Array.isArray(item.pages) ? item.pages.map((page) => ({ ...page })) : [] };
      }
      return {
        ...item,
        cover: item.type === 'Video' && coverIds.has(item.id) ? coverSummary(item.id) : null,
      };
    });

    const previous = runtime.state.wallpapers;
    const next = new Map(records.map((record) => [record.id, record]));
    let added = 0;
    let removed = 0;
    for (const id of next.keys()) if (!previous.has(id)) added += 1;
    for (const id of previous.keys()) if (!next.has(id)) removed += 1;

    // R59：比较实际索引内容（排除异步视频 cover，其变化由 _applyCover 单独 bump；重复 no-op rescan 不误 bump）
    const signatureOf = (rec) => {
      try {
        const rest = { ...rec };
        delete rest.cover;
        return JSON.stringify(rest);
      } catch { return `${rec?.id || ''}|${rec?.rootId || ''}|${rec?.relPath || ''}|${rec?.size || 0}|${rec?.mtime || ''}`; }
    };
    let indexChanged = next.size !== previous.size;
    if (!indexChanged) {
      for (const [id, rec] of next) {
        const old = previous.get(id);
        if (!old || signatureOf(old) !== signatureOf(rec)) { indexChanged = true; break; }
      }
    }
    runtime.state.wallpapers = next;
    runtime.state.list = records.slice().sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    if (indexChanged) {
      runtime.state.revision = (Number(runtime.state.revision) || 0) + 1;
      runtime.state.libraryUpdatedAt = new Date().toISOString();
    }
    const durationMs = Date.now() - startedAt;
    runtime.state.lastScan = { at: new Date().toISOString(), scanned: next.size, truncated, durationMs };

    // 视频且还没有封面的条目丢进本 profile 的后台队列；不 await，API 立刻可服务
    if (runtime.covers && !runtime.removed) this._enqueueMissingCovers(runtime, records);

    for (const warning of warnings || []) {
      console.warn(
        `[scan][profile=${runtime.profileId}] 跳过 ${warning.rootId ? `${warning.rootId}:` : ''}${warning.path}（${warning.error}）`,
      );
    }
    if (truncated) {
      console.warn(`[scan][profile=${runtime.profileId}] 文件数达到上限 ${config.scan.maxFiles}，结果已截断`);
    }

    return { scanned: next.size, added, removed, durationMs, truncated };
  }

  /** 把该 profile 中「视频且无封面」的条目转成 ffmpeg 任务入队（串行队列在后台消费） */
  _enqueueMissingCovers(runtime, records) {
    const rootPaths = new Map(runtime.store.config.roots.map((root) => [root.id, root.path]));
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
    const queued = runtime.covers.enqueueMany(jobs);
    if (queued > 0) {
      console.log(`[covers][profile=${runtime.profileId}] 已入队 ${queued} 个视频封面，串行后台生成`);
    }
  }

  /**
   * 封面生成完成回调：只更新对应 runtime 的内存索引（runtime 已删除则忽略）。
   */
  _applyCover(runtime, id) {
    if (runtime.removed) return;
    const wallpaper = runtime.state.wallpapers.get(id);
    if (!wallpaper || wallpaper.type !== 'Video' || wallpaper.cover) return;
    wallpaper.cover = coverSummary(id);
    runtime.state.revision = (Number(runtime.state.revision) || 0) + 1;
    runtime.state.libraryUpdatedAt = new Date().toISOString();
  }

  /** R59：删除后/其它外部索引变更手动 bump（通常 rescan 已自动处理；保留给封面/测试等显式通知） */
  bumpLibraryRevision(runtime) {
    if (!runtime || runtime.removed) return;
    runtime.state.revision = (Number(runtime.state.revision) || 0) + 1;
    runtime.state.libraryUpdatedAt = new Date().toISOString();
  }

  /**
   * R59：安全删除当前 profile 已索引壁纸条目（Work 删整个 works/<dir>；其它删单文件），可多个批量、逐项独立、一次 rescan。
   * 仅索引中条目；路径必须 strict 在对应 root realpath 内；拒绝 symlink/越界/root 本身；删除前取消并等待该 work 的活动任务；
   * 删除后清封面缓存、rescan（revision bump）、并清理订阅缓存 saved/liked（除非 syncSubscriptions=false 由调用方负责）。
   */
  async deleteWallpapersInRuntime(runtime, rawIds, { syncSubscriptions = true, syncFavorites = true, keepBookmark = false } = {}) {
    const ids = Array.isArray(rawIds) ? rawIds : [];
    const seen = new Set();
    const results = [];
    let anyDeleted = false;
    const subs = runtime.subscriptions || null;
    for (const rawId of ids) {
      const id = typeof rawId === 'string' ? rawId : String(rawId ?? '');
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        if (!id) throw badRequest('invalid_id', '壁纸 id 不能为空');
        if (subs) await subs.cancelActiveForWork(id);
        const wallpaper = runtime.state.wallpapers.get(id);
        if (!wallpaper) throw notFound('wallpaper_not_found', `没有 id 为 ${id} 的壁纸`);
        const root = runtime.store.config.roots.find((r) => r.id === wallpaper.rootId);
        if (!root || !root.path) throw new HttpError(409, 'wallpaper_path_unsafe', '该壁纸没有可用的 root 配置，拒绝删除');
        let rootReal;
        try { rootReal = await fsp.realpath(root.path); } catch { throw new HttpError(409, 'library_root_missing', `壁纸 root 不存在或不可访问：${root.path}`); }
        const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
        const relPath = String(wallpaper.relPath || '').split(String.fromCharCode(92)).join('/');
        if (!relPath || relPath.startsWith('/') || relPath.split('/').some((part) => part === '..' || part === '.' || part === '')) {
          throw new HttpError(400, 'wallpaper_path_unsafe', '壁纸相对路径不安全，拒绝删除');
        }
        let targetPath;
        let expectedType;
        if (wallpaper.type === 'Work') {
          const parts = relPath.split('/');
          if (parts.length !== 3 || parts[0] !== 'works' || parts[2] !== 'work.json') {
            throw new HttpError(400, 'wallpaper_path_unsafe', 'Work 只能删除 works/<目录> 整个作品目录，拒绝删除任意路径');
          }
          targetPath = path.join(rootReal, 'works', parts[1]);
          expectedType = 'dir';
        } else {
          targetPath = path.join(rootReal, ...relPath.split('/'));
          expectedType = 'file';
        }
        const resolved = path.resolve(targetPath);
        if (resolved !== rootReal && !resolved.startsWith(rootWithSep)) throw new HttpError(400, 'wallpaper_path_unsafe', '壁纸路径越出当前 profile root，拒绝删除');
        if (resolved === rootReal) throw new HttpError(400, 'wallpaper_path_unsafe', '不允许删除 root 本身');
        let st;
        try { st = await fsp.lstat(resolved); } catch { throw new HttpError(409, 'wallpaper_missing', '壁纸文件或作品目录不存在（可能已被手动移动/删除，请重新扫描）'); }
        if (st.isSymbolicLink()) throw new HttpError(400, 'wallpaper_path_unsafe', '壁纸条目是符号链接，出于安全不自动删除');
        let realTarget;
        try { realTarget = await fsp.realpath(resolved); } catch { throw new HttpError(409, 'wallpaper_missing', '壁纸路径无法解析'); }
        if (realTarget !== rootReal && !realTarget.startsWith(rootWithSep)) throw new HttpError(400, 'wallpaper_path_unsafe', '壁纸 realpath 越出当前 profile root，拒绝删除');
        if (expectedType === 'dir' && !st.isDirectory()) throw new HttpError(409, 'wallpaper_missing', 'Work 目录不存在或类型不符');
        if (expectedType === 'file' && !st.isFile()) throw new HttpError(409, 'wallpaper_missing', '壁纸条目不是单个文件');
        // 统计将要删除的文件数/字节（Work 递归；不跟随 symlink 子项）
        let removedFiles = 0;
        let freedBytes = 0;
        if (expectedType === 'dir') {
          const walk = async (dir) => {
            let entries = [];
            try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const ent of entries) {
              const p = path.join(dir, ent.name);
              if (ent.isSymbolicLink()) continue;
              if (ent.isDirectory()) await walk(p);
              else if (ent.isFile()) { const s = await fsp.stat(p).catch(() => null); if (s) { removedFiles += 1; freedBytes += s.size; } }
            }
          };
          await walk(resolved);
          await fsp.rm(resolved, { recursive: true, force: true });
        } else {
          removedFiles = 1;
          freedBytes = st.size;
          await fsp.rm(resolved, { force: true });
        }
        // 清该 id 封面缓存（若存在）
        if (runtime.coversDir) {
          for (const suffix of ['.jpg', '.part.jpg']) {
            await fsp.rm(path.join(runtime.coversDir, `${id}${suffix}`), { force: true }).catch(() => {});
          }
        }
        anyDeleted = true;
        const extra = {};
        if (syncFavorites && runtime.pixivAccount && typeof runtime.pixivAccount.onLocalRemoved === 'function' && wallpaper.type === 'Work' && String(wallpaper.source || '').toLowerCase() === 'pixiv') {
          try { const fav = await runtime.pixivAccount.onLocalRemoved('pixiv', String(wallpaper.sourceId ?? ''), { keepBookmark: keepBookmark === true }); if (fav) Object.assign(extra, fav); } catch (err) { extra.favoriteSync = { state: 'failed', action: 'delete', error: { code: err?.code || 'favorite_sync_failed', message: String(err?.message || 'Pixiv 收藏取消失败').slice(0, 200) } }; extra.keptBookmark = false; }
        }
        results.push({ id, ok: true, type: wallpaper.type, removedFiles, freedBytes, ...extra });
      } catch (err) {
        results.push({ id, ok: false, code: err?.code || 'delete_failed', message: String(err?.message || '删除失败'), status: err?.status || 500 });
      }
    }
    if (anyDeleted) {
      try { await this.rescan(runtime); } catch (err) {
        this.warn?.(`[api] 删除后重扫失败：${err.message}`);
        // 文件已删，清除内存索引并 bump 让客户端刷新；下次 rescan 再校准
        for (const r of results) {
          if (r.ok) runtime.state.wallpapers.delete(r.id);
        }
        runtime.state.list = runtime.state.list.filter((item) => !results.some((r) => r.ok && r.id === item.id));
        runtime.state.revision = (Number(runtime.state.revision) || 0) + 1;
        runtime.state.libraryUpdatedAt = new Date().toISOString();
      }
      if (syncSubscriptions && subs && typeof subs._clearSavedCacheForWorkIds === 'function') {
        try { await subs._clearSavedCacheForWorkIds(results.filter((r) => r.ok).map((r) => r.id), { includePreferences: true }); } catch (err) { console.warn(`[api] 删除后清理订阅缓存失败：${err?.message || err}`); }
      }
    }
    return results;
  }

  /** 把播放列表的 items（id 数组）展开成 Wallpaper 对象；缺失的成员跳过并计数 */
  _expandPlaylist(runtime, playlist) {
    const items = [];
    let missingCount = 0;
    for (const id of playlist.items) {
      const wallpaper = runtime.state.wallpapers.get(id);
      if (wallpaper) items.push(cloneWallpaper(wallpaper));
      else missingCount += 1;
    }
    const expanded = { ...clonePlaylist(playlist), items };
    if (missingCount > 0) expanded.missingCount = missingCount;
    return expanded;
  }

  /**
   * `/files/:rootId/*` 用：返回所选 profile 的 roots（不存在/加载失败抛 HttpError）。
   * 不触发扫描（只加载 profile 数据）。
   * @param {string} profileId
   */
  async getProfileRoots(profileId) {
    const runtime = await this._runtime(profileId);
    return runtime.store.config.roots;
  }

  /**
   * `/covers/:id` 用：返回所选 profile 的 covers 目录；profile 不存在 → 404 profile_not_found。
   * 不加载 runtime、不创建目录。
   * @param {string} profileId
   */
  async getCoversDir(profileId) {
    validateProfileId(profileId);
    const profile = this.registry.getProfile(profileId);
    if (!profile) throw notFound('profile_not_found', `没有 id 为 ${profileId} 的 profile`);
    return path.join(this.registry.profileDirPath(profileId), 'covers');
  }

  /**
   * `/thumbs/:subscriptionId/:sourceId` 用：按所选 profile 取订阅作品的缩略图（服务端代理/缓存）。
   * @param {string} profileId
   * @param {string} subscriptionId
   * @param {string} sourceId
   * @param {{includeR18?:boolean}} options
   */
  async getSubscriptionThumbnail(profileId, subscriptionId, sourceId, options = {}) {
    const runtime = await this._runtime(profileId);
    if (!runtime.subscriptions) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
    return runtime.subscriptions.getThumbnail(subscriptionId, sourceId, options);
  }

  /**
   * `/avatars/:subscriptionId` 用：订阅用户头像的服务端代理/缓存。
   * @param {string} profileId
   * @param {string} subscriptionId
   */
  async getSubscriptionAvatar(profileId, subscriptionId) {
    const runtime = await this._runtime(profileId);
    if (!runtime.subscriptions) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
    return runtime.subscriptions.getAvatar(subscriptionId);
  }

  /**
   * `/previews/:subscriptionId/:sourceId/:pageIndex` 用：订阅作品原图页预览（服务端代理/缓存；不写壁纸库/不 export）。
   * @param {string} profileId
   * @param {string} subscriptionId
   * @param {string} sourceId
   * @param {number|string} pageIndex
   * @param {{includeR18?:boolean}} options
   */
  async getSubscriptionPreview(profileId, subscriptionId, sourceId, pageIndex, options = {}) {
    const runtime = await this._runtime(profileId);
    if (!runtime.subscriptions) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
    return runtime.subscriptions.getPreviewPage(subscriptionId, sourceId, pageIndex, options);
  }

  /** R61.2：Pixiv 收藏缩略图代理（server.mjs /api/sources/pixiv/bookmarks/illusts/:id/thumb 调用；返回 binary，不落库） */
  async getPixivBookmarkThumb(profileId, illustId, options = {}) {
    const runtime = await this._runtime(profileId);
    if (!runtime.pixivAccount) throw new HttpError(503, 'source_unavailable', '服务端未启用 Pixiv 账号层');
    return runtime.pixivAccount.getBookmarkThumb(illustId, options);
  }

  /**
   * 处理一个 /api 请求。
   * @param {string} method
   * @param {string} pathname 已经过 URL 解码、形如 `/playlists/pl_xxxx`
   * @param {URLSearchParams} query
   * @param {any} body 已解析的 JSON（GET/DELETE 为 undefined）
   * @param {string} [profileId] 已由 server.mjs 解析的 profile id（缺省 default）
   * @returns {Promise<{status:number, payload:any}>}
   */
  async handle(method, pathname, query, body, profileId = DEFAULT_PROFILE_ID, reqHeaders = {}) {
    // 请求头只读用于可选策略标记（如 X-Allow-R18），不会记录/回显
    const reqHeaderXAllowR18 = typeof reqHeaders['x-allow-r18'] === 'string' ? reqHeaders['x-allow-r18'] : '';
    const seg = pathname.split('/').filter((part) => part.length > 0);
    const route = `/${seg[0] || ''}`;

    // R33b：/api/profiles CRUD（registry 管理，无 profile 上下文；header/query 冲突忽略）
    if (route === '/profiles') {
      return this._handleProfiles(method, seg, query, body);
    }

    // 全局出网代理设置（所有 Profile 共用；不要求 profile 上下文，X-Profile 忽略）
    if (route === '/network-settings') {
      return this._handleNetworkSettings(method, seg, body);
    }

    // 其余所有 API 都在所选 profile 上下文中：先取得/懒加载 runtime（不存在 → 404 profile_not_found）
    const runtime = await this._runtime(profileId);

    // GET /api/health
    if (route === '/health' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      await this.ensureScanned(runtime);
      return {
        status: 200,
        payload: {
          ok: true,
          version: VERSION,
          time: new Date().toISOString(),
          roots: runtime.store.config.roots.map((root) => ({ id: root.id, label: root.label, path: root.path })),
          wallpaperCount: runtime.state.wallpapers.size,
          playlistCount: runtime.store.playlists.length,
          profile: this._profileInfo(profileId),
          revision: Number(runtime.state.revision) || 0,
          libraryUpdatedAt: runtime.state.libraryUpdatedAt || null,
          pendingCount: runtime.subscriptions ? runtime.subscriptions.pendingCount : 0,
        },
      };
    }

    // GET/PUT /api/config：server 全局；roots/scan 属于所选 profile
    if (route === '/config' && seg.length === 1) {
      this._requireMethod(method, ['GET', 'PUT']);
      if (method === 'GET') {
        return {
          status: 200,
          payload: {
            server: this.registry.serverConfig.server,
            roots: runtime.store.config.roots,
            scan: runtime.store.config.scan,
          },
        };
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw badRequest('invalid_config', '配置必须是 JSON 对象');
      }
      const serverNow = this.registry.serverConfig.server;
      const current = { server: serverNow, roots: runtime.store.config.roots, scan: runtime.store.config.scan };
      const merged = mergeConfig(current, body);
      const serverChanged = JSON.stringify(merged.server) !== JSON.stringify(current.server);
      const profileChanged =
        JSON.stringify(merged.roots) !== JSON.stringify(current.roots) ||
        JSON.stringify(merged.scan) !== JSON.stringify(current.scan);
      if (serverChanged) {
        await this.registry.serialize(async () => {
          await this.registry.saveServerConfig(merged.server);
        });
      }
      if (profileChanged) {
        await this._mutate(runtime, async () => {
          await runtime.store.updateConfig({ roots: merged.roots, scan: merged.scan });
        });
      }
      // roots 可能变了：只重扫所选 profile（沿用旧语义：请求体带 roots 字段即重扫）
      if (Object.prototype.hasOwnProperty.call(body, 'roots')) {
        await this.rescan(runtime);
      }
      return {
        status: 200,
        payload: {
          server: this.registry.serverConfig.server,
          roots: runtime.store.config.roots,
          scan: runtime.store.config.scan,
        },
      };
    }

    // POST /api/scan：只重扫所选 profile
    if (route === '/scan' && seg.length === 1) {
      this._requireMethod(method, ['POST']);
      const result = await this.rescan(runtime);
      return { status: 200, payload: { ...result, profile: this._profileInfo(profileId) } };
    }

    // GET /api/wallpapers?q=&type=&root=&page=&size=
    if (route === '/wallpapers' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      await this.ensureScanned(runtime);
      return { status: 200, payload: this._listWallpapers(runtime, query) };
    }

    // R59：POST /api/wallpapers/batch-delete（批量删除，最多200，去重；逐项结果；一次 rescan）
    if (route === '/wallpapers' && seg.length === 2 && seg[1] === 'batch-delete') {
      this._requireMethod(method, ['POST']);
      await this.ensureScanned(runtime);
      const rawIds = body && typeof body === 'object' && !Array.isArray(body) ? body.ids : undefined;
      if (!Array.isArray(rawIds)) throw badRequest('invalid_body', '需要 ids 字符串数组');
      if (rawIds.length > 200) throw badRequest('too_many_ids', '一次最多删除 200 个壁纸');
      const uniqueIds = [];
      const seen = new Set();
      for (const raw of rawIds) {
        if (typeof raw !== 'string' || !raw.trim()) throw badRequest('invalid_body', 'ids 必须是非空字符串数组');
        if (seen.has(raw)) continue;
        seen.add(raw); uniqueIds.push(raw);
      }
      const keepBookmark = body?.keepBookmark === true;
      const rawResults = await this.deleteWallpapersInRuntime(runtime, uniqueIds, { keepBookmark });
      const results = rawResults.map((r) => {
        if (r.ok) return { id: r.id, ok: true, removedFiles: r.removedFiles, freedBytes: r.freedBytes, ...(r.favoriteSync ? { favoriteSync: r.favoriteSync } : {}), ...(r.keptBookmark !== undefined ? { keptBookmark: r.keptBookmark } : {}) };
        return { id: r.id, ok: false, code: r.code, message: r.message };
      });
      const deletedCount = results.filter((r) => r.ok).length;
      const failedCount = results.length - deletedCount;
      const freedBytes = results.reduce((sum, r) => sum + (r.ok ? r.freedBytes || 0 : 0), 0);
      return { status: 200, payload: { ok: failedCount === 0, deletedCount, failedCount, totalCount: results.length, freedBytes, results } };
    }

    // GET/DELETE /api/wallpapers/:id
    if (route === '/wallpapers' && seg.length === 2) {
      this._requireMethod(method, ['GET', 'DELETE']);
      await this.ensureScanned(runtime);
      if (method === 'DELETE') {
        const id = seg[1];
        const keepBookmark = ['1', 'true', 'yes'].includes(String(query.get('keepBookmark') || (body && body.keepBookmark === true ? '1' : '') || '').toLowerCase());
        const rawResults = await this.deleteWallpapersInRuntime(runtime, [id], { keepBookmark });
        const r = rawResults[0];
        if (!r || !r.ok) throw new HttpError(r?.status || 500, r?.code || 'delete_failed', r?.message || '删除壁纸失败');
        return { status: 200, payload: { ok: true, id, type: r.type, removedFiles: r.removedFiles, freedBytes: r.freedBytes, ...(r.favoriteSync ? { favoriteSync: r.favoriteSync } : {}), ...(r.keptBookmark !== undefined ? { keptBookmark: r.keptBookmark } : {}) } };
      }
      const wallpaper = runtime.state.wallpapers.get(seg[1]);
      if (!wallpaper) throw notFound('wallpaper_not_found', `没有 id 为 ${seg[1]} 的壁纸`);
      return { status: 200, payload: cloneWallpaper(wallpaper) };
    }

    // /api/playlists
    if (route === '/playlists' && seg.length === 1) {
      this._requireMethod(method, ['GET', 'POST']);
      if (method === 'GET') {
        return { status: 200, payload: runtime.store.playlists.map(clonePlaylist) };
      }
      const name = normalizeName(body?.name);
      const items = body?.items === undefined ? [] : normalizeItems(body.items);
      const playlist = await this._mutate(runtime, () => runtime.store.createPlaylist({ name, items }));
      return { status: 201, payload: clonePlaylist(playlist) };
    }

    // /api/playlists/:id 与 /api/playlists/:id/items
    if (route === '/playlists' && (seg.length === 2 || seg.length === 3)) {
      const id = seg[1];
      if (seg.length === 3) {
        if (seg[2] !== 'items') throw notFound('not_found', `未知路径：${pathname}`);
        this._requireMethod(method, ['PUT']);
        const items = normalizeItems(body?.items);
        const playlist = await this._mutate(runtime, () => runtime.store.setPlaylistItems(id, items));
        if (!playlist) throw notFound('playlist_not_found', `没有 id 为 ${id} 的播放列表`);
        return { status: 200, payload: clonePlaylist(playlist) };
      }
      this._requireMethod(method, ['GET', 'PATCH', 'DELETE']);
      const playlist = runtime.store.getPlaylist(id);
      if (!playlist) throw notFound('playlist_not_found', `没有 id 为 ${id} 的播放列表`);
      if (method === 'DELETE') {
        await this._mutate(runtime, () => runtime.store.deletePlaylist(id));
        return { status: 200, payload: { ok: true } };
      }
      if (method === 'GET') {
        const expand = String(query.get('expand') || '').trim();
        return {
          status: 200,
          payload: expand === 'items' ? this._expandPlaylist(runtime, playlist) : clonePlaylist(playlist),
        };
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
      const updated = await this._mutate(runtime, () => runtime.store.updatePlaylist(id, { name, settings }));
      if (!updated) throw notFound('playlist_not_found', `没有 id 为 ${id} 的播放列表`);
      return { status: 200, payload: clonePlaylist(updated) };
    }

    // ---------------------------------------------------------------- 订阅源（R33a 占位已升级为 Pixiv 用户订阅）
    // GET /api/sources：适配器注册表（含 pixiv）+ 该 profile 的 sources 配置（只读）
    if (route === '/sources' && seg.length === 1) {
      this._requireFeedReadOnly(method);
      const feed = runtime.feedStore;
      await feed.init();
      const enriched = listSources().map((a) => {
        const isPixiv = a.id === 'pixiv'; const isKemono = a.id === 'kemono';
        const caps = isPixiv
          ? { following: true, bookmarks: true, recommendations: true, save: true, queue: true, auth: { login: 'oauth_pkce', cookieFallback: true, requiresAuth: false, accountActionsRequireOAuth: true } }
          : isKemono
            ? { following: false, bookmarks: false, recommendations: false, save: true, queue: true, auth: { login: 'none', cookieFallback: false, requiresAuth: false } }
            : { following: false, bookmarks: false, recommendations: false, save: true, queue: true, auth: { login: 'none', cookieFallback: false, requiresAuth: false } };
        return { ...a, displayName: isKemono ? 'Pawchive' : a.displayName, order: isPixiv ? 1 : isKemono ? 2 : 99, ready: a.available !== false, capabilityTags: Array.isArray(a.capabilities) ? a.capabilities : [], capabilities: caps };
      });
      let sourceStatus = runtime.subscriptions ? runtime.subscriptions.sourceStatus() : { pixiv: { available: false, authConfigured: false } };
      if (runtime.pixivAuth) {
        try { const ps = await runtime.pixivAuth.status(); sourceStatus = { ...sourceStatus, pixiv: { ...(sourceStatus.pixiv || {}), available: true, authConfigured: ps.loggedIn === true, authMethod: ps.authMethod, loggedIn: ps.loggedIn === true, needsRelogin: ps.needsRelogin === true } }; } catch { /* ignore */ }
      }
      return { status: 200, payload: { schema: FEED_SCHEMA, readonly: true, adapters: enriched, configured: feed.snapshot('sources'), sourceStatus } };
    }

    // R61.2：Pixiv OAuth PKCE 认证 / 设置 / 关注 / 我的收藏 / 收藏同步重试（全部当前 Profile 上下文）
    if (route === '/sources' && seg[1] === 'pixiv') {
      const auth = runtime.pixivAuth; const acct = runtime.pixivAccount;
      if (!auth || !acct) throw new HttpError(503, 'source_unavailable', '服务端未启用 Pixiv 账号层');
      const has = (needle) => seg.includes(needle);
      // GET /api/sources/pixiv/auth/status
      if (seg.length === 4 && seg[2] === 'auth' && seg[3] === 'status') {
        this._requireMethod(method, ['GET']);
        return { status: 200, payload: await auth.status() };
      }
      // POST /api/sources/pixiv/auth/login/start
      if (seg.length === 5 && seg[2] === 'auth' && seg[3] === 'login' && seg[4] === 'start') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: auth.loginStart() };
      }
      // POST /api/sources/pixiv/auth/exchange
      if (seg.length === 4 && seg[2] === 'auth' && seg[3] === 'exchange') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await auth.exchange(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) };
      }
      // POST /api/sources/pixiv/auth/token （power-user refreshToken fallback）
      if (seg.length === 4 && seg[2] === 'auth' && seg[3] === 'token') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await auth.tokenFallback(body && typeof body === 'object' ? body : {}) };
      }
      // POST /api/sources/pixiv/auth/logout
      if (seg.length === 4 && seg[2] === 'auth' && seg[3] === 'logout') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await auth.logout() };
      }
      // GET/PUT /api/sources/pixiv/settings
      if (seg.length === 3 && seg[2] === 'settings') {
        this._requireMethod(method, ['GET', 'PUT']);
        const syncView = () => (runtime.pixivAccount && typeof runtime.pixivAccount.getAutoSyncStatus === 'function' ? { autoSync: runtime.pixivAccount.getAutoSyncStatus() } : {});
        if (method === 'GET') return { status: 200, payload: { ...(await auth.getSettings()), ...syncView() } };
        return { status: 200, payload: { ...(await auth.updateSettings(body && typeof body === 'object' && !Array.isArray(body) ? body : {})), ...syncView() } };
      }
      // GET /api/sources/pixiv/following?refresh=1
      if (seg.length === 3 && seg[2] === 'following') {
        this._requireMethod(method, ['GET']);
        const refresh = ['1', 'true', 'yes'].includes(String(query.get('refresh') || '').toLowerCase());
        return { status: 200, payload: await acct.listFollowing({ refresh }) };
      }
      // POST /api/sources/pixiv/following/import
      if (seg.length === 4 && seg[2] === 'following' && seg[3] === 'import') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await acct.importFollowing(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) };
      }
      // POST /api/sources/pixiv/following/sync
      if (seg.length === 4 && seg[2] === 'following' && seg[3] === 'sync') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await acct.syncFollowing() };
      }
      // POST /api/sources/pixiv/users/:userId/follow | /unfollow
      if (seg.length === 5 && seg[2] === 'users' && (seg[4] === 'follow' || seg[4] === 'unfollow')) {
        this._requireMethod(method, ['POST']);
        if (seg[4] === 'follow') return { status: 200, payload: await acct.followUser(seg[3], body && typeof body === 'object' ? body : {}) };
        return { status: 200, payload: await acct.unfollowUser(seg[3]) };
      }
      // GET /api/sources/pixiv/bookmarks?refresh=1&page&size&cursor
      if (seg.length === 3 && seg[2] === 'bookmarks') {
        this._requireMethod(method, ['GET']);
        const refresh = ['1', 'true', 'yes'].includes(String(query.get('refresh') || '').toLowerCase());
        return { status: 200, payload: await acct.bookmarksList({ refresh, page: query.get('page'), size: query.get('size'), cursor: query.get('cursor') }) };
      }
      // POST /api/sources/pixiv/bookmarks/:illustId/save → 与管理喜欢保存相同的异步 job/queue/落盘/rescan
      if (seg.length === 5 && seg[2] === 'bookmarks' && seg[4] === 'save') {
        this._requireMethod(method, ['POST']);
        const result = await acct.saveBookmark(seg[3]);
        const status = result.saved === true || result.alreadySaved === true ? 200 : 202;
        return { status, payload: result };
      }
      // POST /api/sources/pixiv/favorite-sync/retry body {illustId?}
      if (seg.length === 4 && seg[2] === 'favorite-sync' && seg[3] === 'retry') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: await acct.retryFavoriteSync(body && typeof body === 'object' ? body : {}) };
      }
      this._requireMethod(method, ['GET', 'POST', 'PUT']);
      throw notFound('not_found', `未知 API：${method} /api${pathname}`);
    }

    // /api/subscriptions 与 /api/subscriptions/:id、/:id/sync、/:id/works、/:id/works/:sourceId/like
    if (route === '/subscriptions') {
      const svc = runtime.subscriptions;
      if (!svc) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
      if (seg.length === 1) {
        if (method === 'GET') return { status: 200, payload: svc.list() };
        if (method === 'POST') return { status: 201, payload: await svc.create(body) };
        this._requireMethod(method, ['GET', 'POST']);
      }
      // 服务端解析入口：离线识别来源并规范化 target（不访问上游；客户端靠 /api/sources + 本端点发现来源）
      if (seg.length === 2 && seg[1] === 'parse') {
        this._requireMethod(method, ['POST']);
        const rawBody = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        const input = rawBody.input !== undefined ? rawBody.input
          : rawBody.url !== undefined ? rawBody.url
            : rawBody.target !== undefined ? rawBody.target : '';
        try {
          return { status: 200, payload: svc.parseInput(input, rawBody) };
        } catch (err) {
          if (err instanceof HttpError) {
            err.details = { ...(err.details && typeof err.details === 'object' ? err.details : {}), ok: false, errorCode: err.code };
          }
          throw err;
        }
      }
      if (seg.length === 2) {
        const id = seg[1];
        if (method === 'GET') return { status: 200, payload: svc.get(id) };
        if (method === 'PATCH') return { status: 200, payload: await svc.patch(id, body) };
        if (method === 'DELETE') return { status: 200, payload: await svc.remove(id) };
        this._requireMethod(method, ['GET', 'PATCH', 'DELETE']);
      }
      if (seg.length === 3 && seg[2] === 'sync') {
        this._requireMethod(method, ['POST']);
        const result = await svc.sync(seg[1]);
        return { status: 200, payload: result };
      }
      if (seg.length === 3 && seg[2] === 'works') {
        this._requireMethod(method, ['GET']);
        const pageSize = query.get('pageSize') !== null ? query.get('pageSize') : query.get('size');
        const hideR18 = ['1', 'true', 'yes'].includes(String(query.get('hideR18') || '').toLowerCase());
        const refresh = ['1', 'true', 'yes'].includes(String(query.get('refresh') || '').toLowerCase());
        const q = query.get('q') !== null ? query.get('q') : (query.get('query') !== null ? query.get('query') : '');
        const result = await svc.works(seg[1], { page: query.get('page'), pageSize, hideR18, refresh, q });
        return { status: 200, payload: result };
      }
      if (seg.length === 5 && seg[2] === 'works' && seg[4] === 'save') {
        this._requireMethod(method, ['DELETE']);
        // R59：取消喜欢并清除 —— 活动任务先取消（repair 保留旧保存）；否则安全删已保存 Work 并清缓存/偏好
        const keepBookmark = ['1', 'true', 'yes'].includes(String(query.get('keepBookmark') || (body && body.keepBookmark === true ? '1' : '') || '').toLowerCase());
        const result = await svc.clearSaved(seg[1], seg[3], { keepBookmark });
        return { status: 200, payload: result };
      }
      if (seg.length === 5 && seg[2] === 'works' && seg[4] === 'like') {
        this._requireMethod(method, ['POST']);
        const allowR18 = (body && typeof body === 'object' && body.allowR18 === true)
          || ['1', 'true', 'yes'].includes(String(reqHeaderXAllowR18 || '').toLowerCase());
        // R58：force 可通过 query ?force=1 或 body {force:true} 触发已保存旧作品的图包补齐（仍异步 202 job）
        const force = ['1', 'true', 'yes'].includes(String(query.get('force') || '').toLowerCase())
          || (body && typeof body === 'object' && body.force === true);
        const result = await svc.like(seg[1], seg[3], { allowR18, force });
        const status = result.saved === true || result.alreadySaved === true ? 200 : 202;
        return { status, payload: result };
      }
      throw notFound('not_found', `未知 API：${method} /api${pathname}`);
    }

    // R59：GET /api/works-save-queue —— 当前 profile 队列快照（运行+排队/recent 失败取消）
    if (route === '/works-save-queue') {
      if (!runtime.subscriptions) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
      if (seg.length === 1 && method === 'GET') return { status: 200, payload: runtime.subscriptions.getQueue() };
      if (seg.length === 2 && seg[1] === 'cancel-all' && method === 'POST') {
        const includeRunning = body && typeof body === 'object' && body.includeRunning === true;
        return { status: 200, payload: runtime.subscriptions.cancelAllQueued({ includeRunning }) };
      }
      this._requireMethod(method, ['GET', 'POST']);
      throw notFound('not_found', `未知 API：${method} /api${pathname}`);
    }

    // GET /api/works-save-jobs/:jobId：轮询喜欢=落盘任务的进度/结果；R59 POST .../cancel、.../priority
    if (route === '/works-save-jobs') {
      if (!runtime.subscriptions) throw new HttpError(503, 'source_unavailable', '服务端未启用订阅来源');
      if (seg.length === 2) {
        this._requireMethod(method, ['GET']);
        return { status: 200, payload: runtime.subscriptions.getJob(seg[1]) };
      }
      if (seg.length === 3 && seg[2] === 'cancel') {
        this._requireMethod(method, ['POST']);
        return { status: 200, payload: runtime.subscriptions.cancelJob(seg[1]) };
      }
      if (seg.length === 3 && seg[2] === 'priority') {
        this._requireMethod(method, ['POST']);
        const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        return { status: 200, payload: runtime.subscriptions.prioritizeJob(seg[1], { move: raw.move, top: raw.top === true }) };
      }
      this._requireMethod(method, ['GET', 'POST']);
      throw notFound('not_found', `未知 API：${method} /api${pathname}`);
    }

    // GET /api/candidates?page=&size=：只读透出；无数据时 items 恒空（不造假候选/不实现 verdict 过滤）
    if (route === '/candidates') {
      this._requireFeedReadOnly(method);
      if (seg.length !== 1) throw notFound('not_found', `未知 API：${method} /api${pathname}`);
      const feed = runtime.feedStore;
      await feed.init();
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
      const feed = runtime.feedStore;
      await feed.init();
      const items = feed.snapshot('preferences');
      return {
        status: 200,
        payload: { schema: FEED_SCHEMA, readonly: true, total: items.length, items },
      };
    }

    // GET /api/export：客户端一次拉全量（只含所选 profile；保留旧字段 + profile）
    if (route === '/export' && seg.length === 1) {
      this._requireMethod(method, ['GET']);
      await this.ensureScanned(runtime);
      return {
        status: 200,
        payload: {
          version: VERSION,
          serverTime: new Date().toISOString(),
          wallpapers: [...(runtime.subscriptions ? runtime.subscriptions.getPendingWallpapers() : []), ...runtime.state.list.map(cloneWallpaper)],
          playlists: runtime.store.playlists.map(clonePlaylist),
          profile: this._profileInfo(profileId),
          revision: Number(runtime.state.revision) || 0,
          libraryUpdatedAt: runtime.state.libraryUpdatedAt || null,
        },
      };
    }

    throw notFound('not_found', `未知 API：${method} /api${pathname}`);
  }

  // ---------------------------------------------------------------- /api/profiles CRUD

  async _handleProfiles(method, seg, query, body) {
    if (!query) {
      // query 目前未使用；保留参数以对齐 handle 签名
    }
    if (seg.length > 2) throw notFound('not_found', `未知 API：${method} /api/${seg.join('/')}`);

    if (seg.length === 1) {
      this._requireMethod(method, ['GET', 'POST']);
      if (method === 'GET') {
        return {
          status: 200,
          payload: {
            schema: 1,
            defaultProfile: DEFAULT_PROFILE_ID,
            profiles: this.registry.listProfiles().map(toProfileView),
          },
        };
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw badRequest('invalid_body', '请求体必须是 JSON 对象');
      }
      return this._crudQueue.run(async () => {
        const entry = await this.registry.createProfile({
          name: body.name,
          roots: body.roots === undefined ? [] : body.roots,
          scan: body.scan,
        });
        return { status: 201, payload: toProfileView(entry) };
      });
    }

    const id = seg[1];
    validateProfileId(id);
    this._requireMethod(method, ['GET', 'PATCH', 'DELETE']);

    if (method === 'GET') {
      const profile = this.registry.getProfile(id);
      if (!profile) throw notFound('profile_not_found', `没有 id 为 ${id} 的 profile`);
      return { status: 200, payload: toProfileView(profile) };
    }

    if (method === 'PATCH') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw badRequest('invalid_body', '请求体必须是 JSON 对象');
      }
      const keys = Object.keys(body);
      const immutable = ['id', 'defaultProfile', 'createdAt', 'updatedAt', 'roots', 'scan'].filter((key) => keys.includes(key));
      if (immutable.length > 0) {
        throw badRequest('invalid_body', `不可修改的字段：${immutable.join(', ')}（PATCH 仅支持 name）`);
      }
      const unknown = keys.filter((key) => key !== 'name');
      if (unknown.length > 0) throw badRequest('invalid_body', `未知字段：${unknown.join(', ')}`);
      if (body.name === undefined) throw badRequest('invalid_body', 'PATCH 需要 name');
      return this._crudQueue.run(async () => {
        const entry = await this.registry.renameProfile(id, body.name);
        return { status: 200, payload: toProfileView(entry) };
      });
    }

    // DELETE：default 保护；registry 移除 → 取消 runtime/封面队列 → 删除 profile 目录
    return this._crudQueue.run(async () => {
      if (id === DEFAULT_PROFILE_ID) {
        throw badRequest('default_profile_protected', '默认 profile 不可删除');
      }
      const profile = this.registry.getProfile(id);
      if (!profile) throw notFound('profile_not_found', `没有 id 为 ${id} 的 profile`);
      await this.registry.removeProfile(id);

      const runtime = this.runtimes.get(id);
      if (runtime) {
        runtime.removed = true;
        try { if (runtime.pixivAccount && typeof runtime.pixivAccount.dispose === 'function') runtime.pixivAccount.dispose(); } catch { /* ignore */ }
        this.runtimes.delete(id);
        // 等该 profile 的锁释放（in-flight 扫描/写操作以 404 结束），并释放封面队列后再删目录
        await runtime.lock.run(async () => {
          if (runtime.covers) {
            try {
              await runtime.covers.dispose();
            } catch (err) {
              console.warn(`[profile=${id}] 释放封面队列失败：${err.message}`);
            }
          }
        });
      }
      try {
        await this.registry.deleteProfileDirectory(id);
      } catch (err) {
        console.warn(`[profile=${id}] 删除 profile 目录失败（注册表已移除，可人工清理残留）：${err.message}`);
      }
      return { status: 200, payload: { ok: true, id } };
    });
  }

  /** 壁纸分页/筛选/搜索（所选 profile 的索引） */
  _listWallpapers(runtime, query) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const rootId = String(query.get('root') || '').trim();
    const typeParam = String(query.get('type') || '').trim();
    const types = typeParam ? typeParam.split(',').map((item) => item.trim()).filter(Boolean) : [];

    for (const type of types) {
      if (!WALLPAPER_TYPES.has(type)) {
        throw badRequest('invalid_query', `未知类型：${type}（可选 Img/Video/AnimatedImg/Work）`);
      }
    }
    if (rootId && !runtime.store.config.roots.some((root) => root.id === rootId)) {
      throw badRequest('invalid_query', `未知 root：${rootId}`);
    }

    // R59：活动新保存任务占位（running 在前，其余队列顺序）置前；rootId 过滤会自然排除（占位无 rootId）；type 过滤仅 Work 命中；q 匹配 title/author/sourceId
    const pendingItems = runtime.subscriptions ? runtime.subscriptions.getPendingWallpapers() : [];
    let list = [...pendingItems, ...runtime.state.list];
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
   * 占位接口只读闸门：POST/PUT/PATCH/DELETE 一律 501 not_implemented（不写文件、不伪造成功）；
   * 其它非 GET 方法按 405 处理。
   */
  // ---------------------------------------------------------------- 全局网络代理设置（R53）

  /**
   * GET /api/network-settings：安全视图（不含明文密码/完整含密码 URL）
   * PUT /api/network-settings：保存（立即生效）；POST /api/network-settings/test：测试当前保存值或草稿（不保存）
   * 不要求 profile；API 统一鉴权（AUTH_TOKEN 开启时与其它 /api 一样需要 Bearer）。
   */
  async _handleNetworkSettings(method, seg, body) {
    if (seg.length === 1) {
      if (method === 'GET') {
        return { status: 200, payload: publicNetworkSettingsView() };
      }
      if (method === 'PUT') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('invalid_body', '请求体必须是 JSON 对象');
        const view = await updateNetworkSettings(body);
        return { status: 200, payload: view };
      }
      this._requireMethod(method, ['GET', 'PUT']);
    }
    if (seg.length === 2 && seg[1] === 'test') {
      this._requireMethod(method, ['POST']);
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      // 草稿值与已存配置合并校验（不写盘）；空 body / 只含 enabled 等未给字段时用当前保存值
      const draft = buildSettingsFromInput(raw, getProxyConfig());
      if (!draft.enabled) {
        return { status: 200, payload: { ok: false, viaProxy: false, ms: 0, errorCode: 'proxy_disabled', error: '未启用代理' } };
      }
      const target = parseProxyTestTarget(process.env.PROXY_TEST_TARGET);
      const timeoutRaw = Number.parseInt(String(process.env.PROXY_TEST_TIMEOUT_MS || '9000'), 10);
      const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(30000, Math.max(500, timeoutRaw)) : 9000;
      const result = await testProxyConnection(draft, target.host, target.port, { timeoutMs });
      return { status: 200, payload: result };
    }
    throw notFound('not_found', `未知 API：${method} /api/network-settings${seg.length > 1 ? `/${seg.slice(1).join('/')}` : ''}`);
  }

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
