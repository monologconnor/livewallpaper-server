// 用户订阅服务（每 profile 一个实例）：订阅 CRUD、作品抓取缓存、缩略图代理、喜欢=下载落盘。
//
// 数据布局（profiles/<profileId>/）：
//   subscriptions.json           订阅列表（FeedStore 可写；旧 R33a 空文件/数组直接兼容）
//   preferences.json             喜欢/落盘记录（kind:"like"）
//   subscription-works/<subId>.json  订阅作品缓存（TTL，默认 10 分钟；含内部下载 URL，API 不透出）
//   thumbs/<subId>__<sourceId>.bin   缩略图代理缓存（服务端抓取后本地缓存，不泄露 Cookie 给前端）
//
// 喜欢 = 仅本地落盘（不调用 Pixiv 收藏/点赞接口）：把作品所有页下载到当前 profile 的 roots[0]
// 下的 works/pixiv_<illustId>/，写 work.json 后重命名为正式目录，再触发当前 profile 重扫，
// 使 /api/wallpapers 与 /api/export 立即出现该 Work。临时目录在 works/ 下以 .tmp-pixiv_* 开头，
// 扫描器忽略 . 开头目录；失败清理临时目录，不留下半成品作品。
//
// 下载任务在进程内串行（每 profile 并发 1），POST like 立即返回 202 + job；轮询 GET /api/works-save-jobs/:jobId。
// 单作品去重：已落盘/已在索引 → alreadySaved；同一作品下载中 → 返回现有 job；重复点击幂等。
// 原图优先 original；仅当 original 返回 403/404/410 时退回 regular；两者都失败则任务失败且不落盘半成品。
// 不覆盖已有同名目录：工作目录已存在但不是同一作品（id/source/sourceId 不符）→ 409 work_dir_conflict。

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { HttpError, badRequest, notFound } from './errors.mjs';
import { writeJsonAtomic } from './store.mjs';

const SUB_ID_RE = /^sub_[0-9a-f]{12}$/;
const SOURCE_ID_RE = /^\d{1,20}$/;
const JOB_ID_RE = /^job_[0-9a-f]{12}$/;
const DEFAULT_INTERVAL_MIN = 60;
const MIN_INTERVAL_MIN = 5;
const MAX_INTERVAL_MIN = 10080;

function envInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toInt(value, fallback, min, max) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/** 订阅 id：由 source:userId 稳定派生（同一用户重复添加/删除后再加仍是同一个 id） */
export function makeSubscriptionId(userId) {
  return `sub_${crypto.createHash('sha1').update(`pixiv:${userId}`, 'utf8').digest('hex').slice(0, 12)}`;
}

/** 识别图片格式（magic bytes）；不支持的返回 null */
export function sniffImageExt(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'png';
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  return null;
}

function mimeFromExt(ext) {
  switch (ext) {
    case 'jpg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'bmp': return 'image/bmp';
    case 'avif': return 'image/avif';
    default: return 'application/octet-stream';
  }
}

function originalNameFromUrl(rawUrl, fallback) {
  try {
    const url = new URL(rawUrl);
    const base = url.pathname.split('/').filter(Boolean).pop() || '';
    let decoded = base;
    try { decoded = decodeURIComponent(base); } catch { /* 保留原样 */ }
    return (decoded || fallback).slice(0, 240);
  } catch {
    return fallback;
  }
}

function validateIntervalMin(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < MIN_INTERVAL_MIN || num > MAX_INTERVAL_MIN) {
    throw badRequest('invalid_interval', `intervalMin 必须是 ${MIN_INTERVAL_MIN}-${MAX_INTERVAL_MIN} 的整数（分钟）`);
  }
  return num;
}

function normalizeSubName(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('invalid_name', '订阅备注名必须是字符串');
  const name = value.trim();
  if (name.length > 40) throw badRequest('invalid_name', '订阅备注名不能超过 40 个字符');
  return name || null;
}

export class SubscriptionService {
  /**
   * @param {{api:any, runtime:any, adapter:any, warn?:(msg:string)=>void}} options
   */
  constructor({ api, runtime, adapter, warn = console.warn }) {
    this.api = api;
    this.runtime = runtime;
    this.adapter = adapter;
    this.warn = typeof warn === 'function' ? warn : console.warn;
    this.profileDir = api.registry.profileDirPath(runtime.profileId);
    this.cacheDir = path.join(this.profileDir, 'subscription-works');
    this.thumbsDir = path.join(this.profileDir, 'thumbs');

    const env = process.env;
    this.cacheTtlMs = envInt(env, 'PIXIV_CACHE_TTL_MS', 600000, 0, 86400000);
    this.maxQueue = envInt(env, 'PIXIV_SAVE_QUEUE_MAX', 20, 1, 100);
    this.maxPages = envInt(env, 'PIXIV_MAX_PAGES', 200, 1, 5000);
    this.maxPageBytes = envInt(env, 'PIXIV_MAX_PAGE_BYTES', 50 * 1024 * 1024, 1024, 1024 * 1024 * 1024);
    this.maxThumbBytes = envInt(env, 'PIXIV_MAX_THUMB_BYTES', 5 * 1024 * 1024, 1024, 100 * 1024 * 1024);

    /** @type {Map<string, any>} jobId -> job（进程内；最近的保留，旧的裁剪） */
    this.jobs = new Map();
    /** @type {Map<string, any>} workId -> active job */
    this.activeByWork = new Map();
    /** @type {Map<string, any>} workId -> 最近一次任务（含失败状态，供作品列表展示 saveState/error/progress） */
    this.lastJobByWork = new Map();
    this.pendingCount = 0;
    this.queueTail = Promise.resolve();
    /** @type {Map<string, Promise<any>>} 同一订阅并发 sync 合并 */
    this._syncing = new Map();
  }

  async init() {
    await fsp.mkdir(this.cacheDir, { recursive: true });
    await fsp.mkdir(this.thumbsDir, { recursive: true });
  }

  _assertAlive() {
    if (this.runtime.removed || !this.api.registry.getProfile(this.runtime.profileId)) {
      throw notFound('profile_not_found', `没有 id 为 ${this.runtime.profileId} 的 profile`);
    }
  }

  _locked(fn) {
    return this.runtime.lock.run(async () => {
      this._assertAlive();
      return fn();
    });
  }

  // ---------------------------------------------------------------- 订阅 CRUD

  _subs() {
    return this.runtime.feedStore.snapshot('subscriptions');
  }

  _findSub(id) {
    if (typeof id !== 'string' || !SUB_ID_RE.test(id)) return null;
    return this._subs().find((item) => item && item.id === id) || null;
  }

  _requireSub(id) {
    const sub = this._findSub(id);
    if (!sub) throw notFound('not_found', `没有 id 为 ${String(id).slice(0, 80)} 的订阅`);
    return sub;
  }

  /** 对外订阅视图：补 displayName/avatarUrl/syncState/state/worksCount（不泄漏内部路径/凭证） */
  _subView(sub) {
    const syncing = this._syncing.has(sub.id);
    const state = syncing ? 'syncing' : sub.lastError ? 'error' : sub.lastSyncAt ? 'ready' : 'idle';
    return {
      id: sub.id,
      source: sub.source,
      target: sub.target,
      userId: sub.userId || sub.target,
      name: sub.name || null,
      displayName: sub.displayName || sub.user?.name || `Pixiv 用户 ${sub.target}`,
      // 头像也只给服务端代理地址（不向前端暴露 Pixiv 上游 URL / Cookie）
      avatarUrl: (sub.user?.avatar || sub.avatarUrl) ? `/avatars/${sub.id}` : null,
      enabled: sub.enabled !== false,
      intervalMin: sub.intervalMin,
      lastSyncAt: sub.lastSyncAt || null,
      lastError: sub.lastError || null,
      syncState: state,
      state,
      worksCount: sub.worksCount ?? null,
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
    };
  }

  sourceStatus() {
    return {
      pixiv: {
        available: !!this.adapter,
        authConfigured: typeof this.adapter?.authConfigured === 'function' ? this.adapter.authConfigured() === true : false,
      },
    };
  }

  list() {
    const items = this._subs().map((item) => this._subView(item));
    return { schema: 1, readonly: false, total: items.length, items, sourceStatus: this.sourceStatus() };
  }

  get(id) {
    return { subscription: this._subView(this._requireSub(id)) };
  }

  async create(body) {
    if (!isPlainObject(body)) throw badRequest('invalid_body', '请求体必须是 JSON 对象');
    const source = cleanText(body.source).toLowerCase();
    if (!source) throw badRequest('invalid_source', 'source 必填（当前支持 pixiv）');
    if (source !== 'pixiv') throw badRequest('unsupported_source', `不支持的来源：${source}（当前支持 pixiv）`);
    const rawTarget = body.target !== undefined && body.target !== null && body.target !== '' ? body.target : body.url;
    if (rawTarget === undefined || rawTarget === null || rawTarget === '') {
      throw badRequest('invalid_target', '请填写 target（Pixiv 用户 ID）或 url（用户主页 URL）');
    }
    const parsed = this.adapter.parseTarget(rawTarget);
    const userId = parsed.userId;
    const label = normalizeSubName(body.name);
    const intervalMin = body.intervalMin === undefined ? DEFAULT_INTERVAL_MIN : validateIntervalMin(body.intervalMin);
    let enabled = true;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw badRequest('invalid_enabled', 'enabled 必须是布尔值');
      enabled = body.enabled;
    }

    // 网络解析放在锁外，避免阻塞同 profile 的其它请求
    const user = await this.adapter.resolveUser(userId);

    return this._locked(async () => {
      const subs = this._subs();
      const existing = subs.find((item) => item && item.source === 'pixiv' && String(item.target) === userId);
      if (existing) {
        const err = new HttpError(409, 'already_subscribed', `已订阅该 Pixiv 用户（订阅 id=${existing.id}）`);
        err.details = { existingId: existing.id };
        throw err;
      }
      const now = new Date().toISOString();
      const id = makeSubscriptionId(userId);
      if (subs.some((item) => item && item.id === id)) {
        const err = new HttpError(409, 'already_subscribed', `订阅 id 冲突：${id}`);
        err.details = { existingId: id };
        throw err;
      }
      const entry = {
        id,
        source: 'pixiv',
        target: userId,
        userId,
        name: label,
        displayName: user.name,
        avatarUrl: user.avatar || null,
        user: { id: user.id, name: user.name, avatar: user.avatar || null },
        enabled,
        intervalMin,
        lastSyncAt: null,
        lastError: null,
        worksCount: null,
        createdAt: now,
        updatedAt: now,
      };
      subs.push(entry);
      await this.runtime.feedStore.set('subscriptions', subs);
      return { subscription: this._subView(entry) };
    });
  }

  async patch(id, body) {
    if (!isPlainObject(body)) throw badRequest('invalid_body', '请求体必须是 JSON 对象');
    const keys = Object.keys(body);
    if (keys.length === 0) throw badRequest('invalid_body', 'PATCH 至少需要 name / enabled / intervalMin 之一');
    const unknown = keys.filter((key) => !['name', 'enabled', 'intervalMin'].includes(key));
    if (unknown.length > 0) throw badRequest('invalid_body', `未知或不可修改的字段：${unknown.join(', ')}`);
    const update = {};
    if (body.name !== undefined) update.name = normalizeSubName(body.name);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw badRequest('invalid_enabled', 'enabled 必须是布尔值');
      update.enabled = body.enabled;
    }
    if (body.intervalMin !== undefined) update.intervalMin = validateIntervalMin(body.intervalMin);

    return this._locked(async () => {
      const subs = this._subs();
      const index = subs.findIndex((item) => item && item.id === id);
      if (index < 0) throw notFound('not_found', `没有 id 为 ${String(id).slice(0, 80)} 的订阅`);
      subs[index] = { ...subs[index], ...update, updatedAt: new Date().toISOString() };
      await this.runtime.feedStore.set('subscriptions', subs);
      return { subscription: this._subView(subs[index]) };
    });
  }

  async remove(id) {
    return this._locked(async () => {
      const subs = this._subs();
      const index = subs.findIndex((item) => item && item.id === id);
      if (index < 0) throw notFound('not_found', `没有 id 为 ${String(id).slice(0, 80)} 的订阅`);
      subs.splice(index, 1);
      await this.runtime.feedStore.set('subscriptions', subs);
      // 清理该订阅的缓存与缩略图（已落盘的 Work 与 preferences 喜欢记录保留）
      await fsp.rm(this._cachePath(id), { force: true }).catch(() => {});
      await this._removeThumbsForSub(id).catch(() => {});
      return { deleted: true, ok: true, id };
    });
  }

  // ---------------------------------------------------------------- 缓存文件 / 状态

  _cachePath(id) {
    if (!SUB_ID_RE.test(id)) throw badRequest('invalid_subscription_id', '非法订阅 id');
    return path.join(this.cacheDir, `${id}.json`);
  }

  async _readCache(id) {
    let text;
    try {
      text = await fsp.readFile(this._cachePath(id), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const raw = JSON.parse(text);
      if (!isPlainObject(raw) || !Array.isArray(raw.works)) return null;
      return raw;
    } catch (err) {
      this.warn(`[subscriptions] 缓存文件损坏，忽略并可重新同步：${path.basename(this._cachePath(id))}（${err.message}）`);
      return null;
    }
  }

  async _writeCache(id, cache) {
    await fsp.mkdir(this.cacheDir, { recursive: true });
    await writeJsonAtomic(this._cachePath(id), cache);
  }

  async _removeThumbsForSub(subId) {
    let entries;
    try {
      entries = await fsp.readdir(this.thumbsDir);
    } catch {
      return;
    }
    const prefix = `${subId}__`;
    const avatarPrefix = `avatar__${subId}.`;
    await Promise.all(entries.filter((name) => name.startsWith(prefix) || name.startsWith(avatarPrefix)).map((name) => fsp.rm(path.join(this.thumbsDir, name), { force: true }).catch(() => {})));
  }

  _likes() {
    const prefs = this.runtime.feedStore.snapshot('preferences');
    const map = new Map();
    for (const item of prefs) {
      if (item && item.kind === 'like' && item.source === 'pixiv' && item.sourceId !== undefined) {
        map.set(String(item.sourceId), item);
      }
    }
    return map;
  }

  _enrichWorks(works, subId, oldCache, likes) {
    const oldMap = new Map();
    for (const item of oldCache?.works || []) {
      if (item && item.sourceId !== undefined) oldMap.set(String(item.sourceId), item);
    }
    return works.map((work) => {
      const prev = oldMap.get(String(work.sourceId));
      const like = likes.get(String(work.sourceId));
      const indexed = this.runtime.state.wallpapers.get(work.id);
      const inLibraryEntry = !!(indexed && indexed.type === 'Work' && indexed.source === 'pixiv' && String(indexed.sourceId) === String(work.sourceId));
      const liked = prev?.liked === true || like?.saved === true || inLibraryEntry;
      const saved = prev?.saved === true || like?.saved === true || inLibraryEntry;
      return {
        ...work,
        subscriptionId: subId,
        isR18: work.xRestrict > 0 || work.r18 === true,
        thumbnail: `/thumbs/${subId}/${work.sourceId}${work.xRestrict > 0 || work.r18 === true ? '?includeR18=1' : ''}`,
        liked,
        saved,
        savedAt: saved ? (like?.savedAt || prev?.savedAt || null) : null,
        savedWorkId: saved ? (like?.workId || prev?.savedWorkId || work.id) : null,
      };
    });
  }

  async _recordSyncError(id, err) {
    const errorObj = { code: err?.code || 'upstream_error', message: String(err?.message || '同步失败').slice(0, 300), at: new Date().toISOString() };
    try {
      await this._locked(async () => {
        const subs = this._subs();
        const index = subs.findIndex((item) => item && item.id === id);
        if (index < 0) return;
        subs[index] = { ...subs[index], lastError: errorObj, updatedAt: new Date().toISOString() };
        await this.runtime.feedStore.set('subscriptions', subs);
      });
    } catch (e) {
      this.warn(`[subscriptions] 记录 lastError 失败：${e.message}`);
    }
    return errorObj;
  }

  // ---------------------------------------------------------------- 同步（抓取 Pixiv 用户作品）与浏览

  sync(id) {
    this._requireSub(id);
    const existing = this._syncing.get(id);
    if (existing) return existing;
    const promise = this._doSync(id).finally(() => {
      if (this._syncing.get(id) === promise) this._syncing.delete(id);
    });
    this._syncing.set(id, promise);
    return promise;
  }

  async _doSync(id) {
    const sub = this._requireSub(id);
    const oldCache = await this._readCache(id);
    try {
      const user = await this.adapter.resolveUser(sub.target);
      const fetched = await this.adapter.fetchUserWorks(sub.target);
      const likes = this._likes();
      const works = this._enrichWorks(fetched.works, id, oldCache, likes);
      const fetchedAt = new Date().toISOString();
      const cache = {
        schema: 1,
        subscriptionId: id,
        source: 'pixiv',
        target: sub.target,
        fetchedAt,
        user,
        totalIds: fetched.totalIds,
        truncated: fetched.truncated === true,
        skipped: fetched.skipped || [],
        works,
      };
      const oldIds = new Set((oldCache?.works || []).map((item) => String(item.sourceId)));
      const newIds = new Set(works.map((item) => String(item.sourceId)));
      const added = [...newIds].filter((x) => !oldIds.has(x)).length;
      const removed = [...oldIds].filter((x) => !newIds.has(x)).length;

      const result = await this._locked(async () => {
        const current = this._findSub(id);
        if (!current) throw notFound('not_found', `没有 id 为 ${id} 的订阅`);
        // 再确认目标未变（PATCH 不允许改 target；防御性检查）
        if (String(current.target) !== String(sub.target)) throw new HttpError(409, 'subscription_changed', '订阅目标在同步期间发生变化，请重试');
        await this._writeCache(id, cache);
        const subs = this._subs();
        const index = subs.findIndex((item) => item && item.id === id);
        if (index < 0) throw notFound('not_found', `没有 id 为 ${id} 的订阅`);
        subs[index] = {
          ...subs[index],
          user: { id: user.id, name: user.name, avatar: user.avatar || null },
          displayName: user.name,
          avatarUrl: user.avatar || null,
          lastSyncAt: fetchedAt,
          lastError: null,
          worksCount: works.length,
          updatedAt: new Date().toISOString(),
        };
        await this.runtime.feedStore.set('subscriptions', subs);
        return subs[index];
      });
      return {
        ok: true,
        subscriptionId: id,
        subscription: this._subView(result),
        syncedAt: fetchedAt,
        total: works.length,
        totalIds: fetched.totalIds,
        truncated: fetched.truncated === true,
        skipped: fetched.skipped || [],
        added,
        removed,
      };
    } catch (err) {
      const errorObj = await this._recordSyncError(id, err);
      if (err instanceof HttpError) {
        err.syncError = errorObj;
        throw err;
      }
      throw new HttpError(502, 'upstream_error', `同步 Pixiv 订阅失败：${String(err?.message || '未知错误').slice(0, 200)}`);
    }
  }

  /**
   * 浏览订阅作品（分页 + liked/saved/任务状态；R-18 默认以 isR18 标记返回元数据，缩略图需显式 includeR18=1）。
   * 缓存缺失/TTL 到期且 enabled 时自动同步；自动同步失败但已有旧缓存时返回旧缓存（stale:true + error）。
   * 兼容 pageSize / size 两种分页参数（pageSize 优先），默认 24，上限 50。
   */
  async works(id, { page = 1, pageSize, size, hideR18 = false, refresh = false } = {}) {
    let sub = this._requireSub(id);
    let cache = await this._readCache(id);
    const ageMs = cache?.fetchedAt ? Date.now() - Date.parse(cache.fetchedAt) : Number.POSITIVE_INFINITY;
    const expired = !cache || !Number.isFinite(ageMs) || ageMs > this.cacheTtlMs;
    let syncError = null;
    let refreshed = false;

    if (refresh || (expired && sub.enabled)) {
      try {
        await this.sync(id);
        cache = await this._readCache(id);
        refreshed = true;
      } catch (err) {
        if (refresh || !cache) throw err;
        syncError = { code: err?.code || 'upstream_error', message: String(err?.message || '同步失败').slice(0, 300) };
      }
    }
    sub = this._findSub(id) || sub;
    if (!cache) {
      if (!sub.enabled) throw new HttpError(409, 'subscription_disabled', '订阅已停用且尚无作品缓存；启用后可浏览');
      throw new HttpError(502, 'upstream_error', '暂无作品缓存，请稍后重试同步');
    }
    const all = Array.isArray(cache.works) ? cache.works : [];
    const visible = hideR18 ? all.filter((work) => !(work.xRestrict > 0 || work.r18 === true)) : all;
    const r18Count = all.filter((work) => work.xRestrict > 0 || work.r18 === true).length;
    const safePage = toInt(page, 1, 1, Number.MAX_SAFE_INTEGER);
    const safeSize = toInt(pageSize !== undefined ? pageSize : size, 24, 1, 50);
    const start = (safePage - 1) * safeSize;
    const slice = visible.slice(start, start + safeSize);
    const items = slice.map((work) => this._publicWork(work));
    const cacheAge = cache.fetchedAt ? Date.now() - Date.parse(cache.fetchedAt) : Number.POSITIVE_INFINITY;
    return {
      schema: 1,
      subscriptionId: id,
      subscription: this._subView(sub),
      total: visible.length,
      page: safePage,
      pageSize: safeSize,
      size: safeSize,
      items,
      hasMore: start + items.length < visible.length,
      r18Count,
      r18Hidden: hideR18 ? r18Count : 0,
      fetchedAt: cache.fetchedAt || null,
      stale: !refreshed && (!Number.isFinite(cacheAge) || cacheAge > this.cacheTtlMs),
      truncated: cache.truncated === true,
      lastSyncAt: sub.lastSyncAt || cache.fetchedAt || null,
      error: syncError,
    };
  }

  /**
   * 列表项对外字段（对齐客户端 UX）：去掉内部 pages/上游 URL；thumbUrl/previewUrl 只给服务端代理地址；
   * saveState = not_saved | queued | downloading | saved | failed；saved 为“已喜欢/已落盘”唯一真值。
   */
  _publicWork(work) {
    const { pages, upstreamThumbUrl, ...rest } = work;
    const sourceId = String(work.sourceId);
    const workId = work.id || `pixiv:${sourceId}`;
    const r18 = work.xRestrict > 0 || work.r18 === true || work.isR18 === true;
    const indexed = this.runtime.state.wallpapers.get(workId);
    const inLibraryEntry = !!(indexed && indexed.type === 'Work' && indexed.source === 'pixiv' && String(indexed.sourceId) === sourceId);
    const saved = work.saved === true || inLibraryEntry;
    const inLibrary = saved && inLibraryEntry;
    const activeJob = this.activeByWork.get(workId);
    const lastJob = activeJob || this.lastJobByWork.get(workId) || null;
    const total = Number(work.pageCount) || (Array.isArray(pages) ? pages.length : 0);
    let saveState = saved ? 'saved' : 'not_saved';
    let progress = saved ? { done: total, total } : null;
    let error = null;
    if (!saved && lastJob) {
      if (lastJob.status === 'queued') saveState = 'queued';
      else if (lastJob.status === 'running') saveState = 'downloading';
      else if (lastJob.status === 'failed') saveState = 'failed';
      else if (lastJob.status === 'done') saveState = 'saved';
      progress = { done: lastJob.progress?.done || 0, total: lastJob.progress?.total || total };
      if (saveState === 'failed' && lastJob.error) error = { code: lastJob.error.code, message: lastJob.error.message };
    }
    const thumb = work.thumbnail || `/thumbs/${work.subscriptionId}/${sourceId}${r18 ? '?includeR18=1' : ''}`;
    const savedFlag = saved || saveState === 'saved';
    return {
      ...rest,
      source: 'pixiv',
      sourceId,
      title: work.title || `作品 ${sourceId}`,
      author: work.author || null,
      authorId: work.authorId || null,
      sourceUrl: work.sourceUrl || `https://www.pixiv.net/artworks/${sourceId}`,
      pageCount: total,
      isR18: r18,
      r18,
      thumbUrl: thumb,
      thumbnail: thumb,
      previewUrl: thumb,
      tags: Array.isArray(work.tags) ? work.tags : [],
      saveState,
      saved: savedFlag,
      liked: savedFlag,
      inLibrary: savedFlag && (inLibrary || this.runtime.state.wallpapers.has(workId)),
      progress,
      error,
      workId,
      savedAt: savedFlag ? (work.savedAt || null) : null,
      likedAt: savedFlag ? (work.savedAt || null) : null,
      savedWorkId: savedFlag ? workId : null,
    };
  }

  // ---------------------------------------------------------------- 头像代理（/avatars/:subId）

  /** 订阅用户头像：服务端代抓并缓存（1MB 上限，校验图片 magic），不暴露上游地址/Cookie */
  async getAvatar(id) {
    const sub = this._requireSub(id);
    const upstream = sub.user?.avatar || sub.avatarUrl || '';
    if (!upstream) throw notFound('avatar_not_found', '该订阅没有可用的头像');
    const cacheFile = path.join(this.thumbsDir, `avatar__${id}.bin`);
    try {
      const stat = await fsp.stat(cacheFile);
      if (stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024) {
        const buffer = await fsp.readFile(cacheFile);
        const ext = sniffImageExt(buffer);
        if (ext) return { buffer, contentType: mimeFromExt(ext), ext };
        await fsp.rm(cacheFile, { force: true }).catch(() => {});
      }
    } catch (err) {
      if (err.code !== 'ENOENT') { /* 缓存读取失败不致命，继续重新抓取 */ }
    }
    const { buffer } = await this.adapter.downloadBinary(upstream, { maxBytes: 1024 * 1024 });
    const ext = sniffImageExt(buffer);
    if (!ext) throw new HttpError(502, 'upstream_bad_response', 'Pixiv 头像不是受支持的图片格式');
    await fsp.mkdir(this.thumbsDir, { recursive: true });
    const tmp = path.join(this.thumbsDir, `.avatar__${id}.${process.pid}.${Date.now()}.tmp`);
    try {
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, cacheFile);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return { buffer, contentType: mimeFromExt(ext), ext };
  }

  // ---------------------------------------------------------------- 缩略图代理（/thumbs/:subId/:sourceId）

  async getThumbnail(id, sourceId, { includeR18 = false } = {}) {
    this._requireSub(id);
    if (!SOURCE_ID_RE.test(String(sourceId))) throw notFound('work_not_found', '非法作品 id');
    let cache = await this._readCache(id);
    let work = cache?.works?.find((item) => String(item.sourceId) === String(sourceId));
    if (!work) {
      try {
        await this.sync(id);
        cache = await this._readCache(id);
        work = cache?.works?.find((item) => String(item.sourceId) === String(sourceId));
      } catch (err) {
        // 同步失败且无缓存：如实返回错误
        throw err;
      }
    }
    if (!work) throw notFound('work_not_found', `订阅缓存中没有作品 ${sourceId}`);
    if ((work.xRestrict > 0 || work.r18 === true) && !includeR18) {
      throw new HttpError(403, 'r18_not_allowed', 'R-18 作品缩略图需显式允许（请求头 X-Include-R18: 1 或 ?includeR18=1）');
    }
    if (!work.upstreamThumbUrl) throw notFound('thumbnail_unavailable', '该作品没有可用的缩略图地址');

    const cacheFile = path.join(this.thumbsDir, `${id}__${sourceId}.bin`);
    try {
      const stat = await fsp.stat(cacheFile);
      if (stat.isFile() && stat.size > 0 && stat.size <= this.maxThumbBytes) {
        const buffer = await fsp.readFile(cacheFile);
        const ext = sniffImageExt(buffer);
        if (ext) return { buffer, contentType: mimeFromExt(ext), ext, cached: true };
        await fsp.rm(cacheFile, { force: true }).catch(() => {});
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // 读缓存失败不致命，继续尝试重新抓取
      }
    }

    const { buffer } = await this.adapter.downloadBinary(work.upstreamThumbUrl, { maxBytes: this.maxThumbBytes });
    const ext = sniffImageExt(buffer);
    if (!ext) throw new HttpError(502, 'upstream_bad_response', 'Pixiv 缩略图不是受支持的图片格式');
    await fsp.mkdir(this.thumbsDir, { recursive: true });
    const tmp = path.join(this.thumbsDir, `.${id}__${sourceId}.${process.pid}.${Date.now()}.tmp`);
    try {
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, cacheFile);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return { buffer, contentType: mimeFromExt(ext), ext, cached: false };
  }

  // ---------------------------------------------------------------- 喜欢 = 落盘保存

  _resolveLibraryRoot() {
    const roots = this.runtime.store.config.roots;
    if (!Array.isArray(roots) || roots.length === 0) {
      throw new HttpError(409, 'no_library_root', '当前 Profile 没有配置壁纸库（roots），无法保存作品；请先在「设置」里添加壁纸库');
    }
    const root = roots[0];
    const rootAbs = path.resolve(String(root.path || ''));
    return { root, rootAbs };
  }

  async _checkRootWritable(rootAbs) {
    let stat;
    try {
      stat = await fsp.stat(rootAbs);
    } catch {
      throw new HttpError(409, 'library_root_missing', '当前 Profile 的第一个壁纸库目录不存在或不可访问，请检查 roots 配置');
    }
    if (!stat.isDirectory()) throw new HttpError(409, 'library_root_missing', '当前 Profile 的第一个壁纸库路径不是目录');
    try {
      await fsp.access(rootAbs, fsConstants.W_OK | fsConstants.R_OK | fsConstants.X_OK);
    } catch {
      throw new HttpError(409, 'library_root_not_writable', '当前 Profile 的第一个壁纸库目录不可写，无法保存作品');
    }
  }

  _workPaths(rootAbs, sourceId) {
    if (!SOURCE_ID_RE.test(String(sourceId))) throw badRequest('invalid_work_id', '非法作品 id');
    const worksDir = path.join(rootAbs, 'works');
    const targetDir = path.join(worksDir, `pixiv_${sourceId}`);
    const rel = path.relative(rootAbs, targetDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(400, 'invalid_work_id', '非法作品路径');
    return { worksDir, targetDir };
  }

  async _inspectExisting(sourceId, targetDir) {
    const workId = `pixiv:${sourceId}`;
    const indexed = this.runtime.state.wallpapers.get(workId);
    if (indexed && indexed.type === 'Work' && indexed.source === 'pixiv' && String(indexed.sourceId) === String(sourceId)) {
      return { exists: true, valid: true, source: 'index' };
    }
    let stat;
    try {
      stat = await fsp.stat(targetDir);
    } catch (err) {
      if (err.code === 'ENOENT') return { exists: false, valid: false };
      throw err;
    }
    if (!stat.isDirectory()) return { exists: true, valid: false, reason: 'not_directory' };
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(targetDir, 'work.json'), 'utf8'));
      if (raw && typeof raw === 'object' && raw.id === workId && raw.source === 'pixiv' && String(raw.sourceId) === String(sourceId)) {
        return { exists: true, valid: true, source: 'dir' };
      }
      return { exists: true, valid: false, reason: 'id_mismatch' };
    } catch {
      return { exists: true, valid: false, reason: 'invalid_work_json' };
    }
  }

  /**
   * 喜欢该作品：幂等检查 → （必要时）入队异步下载。返回 `{saved, alreadySaved, job, ...}`。
   */
  async like(id, rawSourceId, { allowR18 = false } = {}) {
    const sub = this._requireSub(id);
    const sourceId = String(rawSourceId || '');
    if (!SOURCE_ID_RE.test(sourceId)) throw badRequest('invalid_work_id', '非法作品 id（应为数字 Pixiv 作品 ID）');
    const workId = `pixiv:${sourceId}`;

    const { rootAbs } = this._resolveLibraryRoot();
    await this._checkRootWritable(rootAbs);
    const { targetDir } = this._workPaths(rootAbs, sourceId);

    // 已落盘/已在索引：幂等返回 alreadySaved（不覆盖、不重复下载）
    const existing = await this._inspectExisting(sourceId, targetDir);
    if (existing.exists) {
      if (existing.valid) {
        if (!this.runtime.state.wallpapers.has(workId)) {
          try { await this.api.rescan(this.runtime); } catch (err) { this.warn(`[subscriptions] alreadySaved 重扫失败：${err.message}`); }
        }
        await this._markSaved(id, sourceId, null);
        const total = Number(this.runtime.state.wallpapers.get(workId)?.pageCount) || null;
        return {
          saved: true, alreadySaved: true, alreadySaving: false, saveState: 'saved',
          workId, subscriptionId: id, inLibrary: true, progress: total ? { done: total, total } : null,
          jobId: null, job: null, workDir: `works/pixiv_${sourceId}`,
        };
      }
      throw new HttpError(409, 'work_dir_conflict', `目标目录 works/pixiv_${sourceId} 已存在但不是同一作品（${existing.reason || '内容不符'}），为保护已有文件未覆盖；请先备份/移走该目录再试`);
    }

    const active = this.activeByWork.get(workId);
    if (active) {
      return {
        saved: false, alreadySaved: false, alreadySaving: true,
        saveState: active.status === 'queued' ? 'queued' : 'downloading',
        progress: { done: active.progress.done, total: active.progress.total },
        workId, subscriptionId: id, inLibrary: false, jobId: active.id, job: this._publicJob(active),
      };
    }

    // 取作品缓存信息；缓存里没有则先同步一次（新发布作品可能尚未进缓存）
    let cache = await this._readCache(id);
    let item = cache?.works?.find((work) => String(work.sourceId) === sourceId);
    if (!item) {
      await this.sync(id);
      cache = await this._readCache(id);
      item = cache?.works?.find((work) => String(work.sourceId) === sourceId);
    }
    if (!item) throw notFound('work_not_found', `订阅 ${id} 的作品缓存中没有 ${sourceId}（可能已删除或不在该用户公开作品中）`);
    if (String(item.authorId || '') !== String(sub.target)) {
      throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅用户 ${sub.target}`);
    }
    // R-18：列表仅返回带 isR18 标记的元数据，缩略图需显式 includeR18=1；喜欢=用户明确点击的本接口调用，
    // 不自动保存任何作品。allowR18 参数/请求头保留兼容，但不再作为额外门槛（受限内容若上游要求登录则返回 auth_required）。
    if (item.illustType === 2 || item.workType === 'ugoira') {
      throw new HttpError(400, 'unsupported_work', '暂不支持保存 Pixiv 动图（ugoira）作品');
    }
    if (!item.supported || !Array.isArray(item.pages) || item.pages.length === 0) {
      throw new HttpError(400, 'unsupported_work', `该作品暂不可保存（${item.unsupportedReason || '页面不可用'}）`);
    }
    if (item.pages.length > this.maxPages) {
      throw new HttpError(400, 'too_many_pages', `作品页数 ${item.pages.length} 超过上限 ${this.maxPages}`);
    }
    if (this.pendingCount >= this.maxQueue) {
      throw new HttpError(429, 'save_queue_full', `保存队列已满（上限 ${this.maxQueue}），请稍后再试`);
    }

    const job = this._enqueueJob({ subscriptionId: id, item, allowR18 });
    return {
      saved: false, alreadySaved: false, alreadySaving: false,
      saveState: 'queued', progress: { done: 0, total: job.progress.total },
      workId, subscriptionId: id, inLibrary: false, jobId: job.id, job: this._publicJob(job),
    };
  }

  _enqueueJob({ subscriptionId, item, allowR18 }) {
    const now = new Date().toISOString();
    const id = `job_${crypto.randomBytes(6).toString('hex')}`;
    const job = {
      id,
      subscriptionId,
      sourceId: String(item.sourceId),
      workId: `pixiv:${item.sourceId}`,
      status: 'queued',
      progress: { done: 0, total: Array.isArray(item.pages) ? item.pages.length : Number(item.pageCount) || 0 },
      receivedBytes: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      error: null,
      result: null,
      _item: item,
      _allowR18: allowR18 === true,
      _tmpDir: null,
      _renamed: false,
    };
    this.jobs.set(id, job);
    this.activeByWork.set(job.workId, job);
    this.lastJobByWork.set(job.workId, job);
    this.pendingCount += 1;
    this.queueTail = this.queueTail.then(() => this._runJob(job)).catch((err) => {
      // _runJob 自己应已捕获；这里兜底避免队列断链
      this.warn(`[subscriptions] 保存任务异常：${err?.message || err}`);
    });
    return job;
  }

  _publicJob(job) {
    return {
      id: job.id,
      subscriptionId: job.subscriptionId,
      sourceId: job.sourceId,
      workId: job.workId,
      status: job.status,
      progress: { done: job.progress.done, total: job.progress.total },
      receivedBytes: job.receivedBytes,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error ? { ...job.error } : null,
      result: job.result ? structuredClone(job.result) : null,
    };
  }

  getJob(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw notFound('job_not_found', '没有该保存任务');
    const job = this.jobs.get(jobId);
    if (!job) throw notFound('job_not_found', '没有该保存任务（任务记录仅保留在本次服务进程内）');
    return this._publicJob(job);
  }

  _trimJobs() {
    // 只保留最近 100 个已完成/失败任务，防止长期运行内存无限增长
    if (this.jobs.size <= 100) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= 100) break;
      if (job.status === 'done' || job.status === 'failed') this.jobs.delete(id);
    }
  }

  async _downloadPage(page, job) {
    const candidates = [];
    if (page.originalUrl) candidates.push({ url: page.originalUrl, quality: 'original' });
    if (page.regularUrl && page.regularUrl !== page.originalUrl) candidates.push({ url: page.regularUrl, quality: 'regular' });
    if (candidates.length === 0) throw new HttpError(400, 'pages_unavailable', '作品页面没有可下载的 URL');
    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      try {
        const { buffer, contentType } = await this.adapter.downloadBinary(candidate.url, { maxBytes: this.maxPageBytes });
        if (!buffer || buffer.length === 0) throw new HttpError(400, 'invalid_image', '下载的页面内容为空');
        const ext = sniffImageExt(buffer);
        if (!ext) {
          throw new HttpError(400, 'invalid_image', `下载内容不是受支持的图片格式（Content-Type: ${contentType || '未知'}）`);
        }
        return { buffer, ext, quality: candidate.quality };
      } catch (err) {
        lastError = err;
        const canFallback = candidate.quality === 'original' && i < candidates.length - 1
          && err instanceof HttpError && ['upstream_forbidden', 'upstream_not_found', 'upstream_gone'].includes(err.code);
        if (canFallback) {
          job._fallbacks = job._fallbacks || [];
          job._fallbacks.push({ page: page.page, from: 'original', to: 'regular', reason: err.code });
          continue;
        }
        throw err;
      }
    }
    throw lastError || new HttpError(400, 'pages_unavailable', '作品页面没有可下载的 URL');
  }

  _mapJobError(err) {
    const rawCode = err?.code || 'save_failed';
    const message = String(err?.message || '保存失败').slice(0, 300);
    if (rawCode === 'ENOSPC' || /no space left|disk full|ENOSPC/i.test(message)) {
      return { code: 'disk_full', message: '磁盘空间不足，保存失败' };
    }
    const passthrough = ['unsupported_work', 'too_many_pages', 'no_library_root', 'library_root_missing', 'library_root_not_writable', 'work_dir_conflict', 'work_not_found', 'rate_limited', 'auth_required', 'source_unavailable', 'not_found'];
    if (passthrough.includes(rawCode)) return { code: rawCode, message };
    return { code: 'download_failed', message, causeCode: rawCode };
  }

  _bump(job) {
    job.updatedAt = new Date().toISOString();
  }

  async _runJob(job) {
    const startedAt = new Date().toISOString();
    job.status = 'running';
    job.startedAt = startedAt;
    this._bump(job);
    try {
      this._assertAlive();
      const sub = this._findSub(job.subscriptionId);
      if (!sub) throw notFound('not_found', '订阅已被删除，任务取消');
      const sourceId = job.sourceId;

      // 下载前重新取一次详情，避免缓存中的原图 URL 过期（同时确保 R-18/类型策略以最新上游为准）
      const fresh = await this.adapter.fetchIllustWork(sourceId);
      if (String(fresh.authorId || '') !== String(sub.target)) {
        throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅用户 ${sub.target}`);
      }
      // R-18 不自动保存：只有用户显式调用 like 才会进入本任务；受限内容若上游要求登录会返回 auth_required
      if (fresh.illustType === 2 || fresh.workType === 'ugoira') {
        throw new HttpError(400, 'unsupported_work', '暂不支持保存 Pixiv 动图（ugoira）作品');
      }
      if (!fresh.supported || !Array.isArray(fresh.pages) || fresh.pages.length === 0) {
        throw new HttpError(400, 'unsupported_work', `该作品暂不可保存（${fresh.unsupportedReason || '页面不可用'}）`);
      }
      if (fresh.pages.length > this.maxPages) {
        throw new HttpError(400, 'too_many_pages', `作品页数 ${fresh.pages.length} 超过上限 ${this.maxPages}`);
      }

      const { rootAbs } = this._resolveLibraryRoot();
      // 只允许写 roots[0] 下的 works/pixiv_<数字>（目录名由数字 id 构造，天然防 .. 注入）
      await this._checkRootWritable(rootAbs);
      const { worksDir, targetDir } = this._workPaths(rootAbs, sourceId);
      try {
        await fsp.mkdir(worksDir, { recursive: true });
      } catch (err) {
        throw new HttpError(409, 'library_root_not_writable', `无法创建 works 目录（${err.code || err.message}）`);
      }

      // 已有同名目录/已落盘：不覆盖（下载前再查一次，缩小竞态窗口）
      const existingBefore = await this._inspectExisting(sourceId, targetDir);
      if (existingBefore.exists) {
        if (!existingBefore.valid) {
          throw new HttpError(409, 'work_dir_conflict', `目标目录 works/pixiv_${sourceId} 已存在但不是同一作品（${existingBefore.reason || '内容不符'}），为保护已有文件未覆盖`);
        }
        job.status = 'done';
        job.result = {
          saved: true,
          alreadySaved: true,
          workId: job.workId,
          subscriptionId: job.subscriptionId,
          workDir: `works/pixiv_${sourceId}`,
          pageCount: fresh.pages.length,
          quality: {},
          warning: null,
        };
        await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id });
        return;
      }

      // 清理该作品上次异常退出留下的隐藏临时目录（仅限本模块命名格式）
      try {
        const entries = await fsp.readdir(worksDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name.startsWith(`.tmp-pixiv_${sourceId}-`)) {
            await fsp.rm(path.join(worksDir, entry.name), { recursive: true, force: true }).catch(() => {});
          }
        }
      } catch { /* 清理旧临时目录失败不影响当前任务 */ }

      const tmpDir = path.join(worksDir, `.tmp-pixiv_${sourceId}-${job.id}`);
      job._tmpDir = tmpDir;
      await fsp.mkdir(tmpDir, { recursive: true });

      const pagesOut = [];
      const qualities = {};
      let totalBytes = 0;
      const orderedPages = fresh.pages.slice().sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
      job.progress.total = orderedPages.length;
      for (let index = 0; index < orderedPages.length; index += 1) {
        this._assertAlive();
        const page = orderedPages[index];
        const dl = await this._downloadPage({ ...page, page: index }, job);
        const file = `p${index}.${dl.ext}`;
        await fsp.writeFile(path.join(tmpDir, file), dl.buffer);
        qualities[dl.quality] = (qualities[dl.quality] || 0) + 1;
        totalBytes += dl.buffer.length;
        pagesOut.push({
          page: index,
          file,
          originalName: originalNameFromUrl(page.originalUrl || page.regularUrl, file),
          quality: dl.quality,
        });
        job.progress.done = index + 1;
        job.receivedBytes = totalBytes;
        this._bump(job);
      }

      const now = new Date().toISOString();
      const workJson = {
        schema: 1,
        id: fresh.id,
        source: 'pixiv',
        sourceId: fresh.sourceId,
        title: fresh.title,
        author: fresh.author || null,
        authorId: fresh.authorId || null,
        sourceUrl: fresh.sourceUrl,
        cover: pagesOut[0].file,
        pageCount: pagesOut.length,
        pages: pagesOut.map((page) => ({
          page: page.page,
          file: page.file,
          originalName: page.originalName,
          quality: page.quality,
        })),
        missingPages: [],
        tags: fresh.tags || [],
        createTime: fresh.createTime || null,
        xRestrict: fresh.xRestrict || 0,
        illustType: fresh.illustType || 0,
        state: 'local',
        subscriptionId: job.subscriptionId,
        savedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      await fsp.writeFile(path.join(tmpDir, 'work.json'), `${JSON.stringify(workJson, null, 2)}\n`, 'utf8');

      // 原子提交：临时目录 → 正式目录（同文件系统 rename）。目标若在下载期间出现，按幂等/冲突规则处理。
      const existingAfter = await this._inspectExisting(sourceId, targetDir);
      if (existingAfter.exists) {
        if (!existingAfter.valid) {
          throw new HttpError(409, 'work_dir_conflict', `目标目录 works/pixiv_${sourceId} 已存在但不是同一作品（${existingAfter.reason || '内容不符'}），为保护已有文件未覆盖`);
        }
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        job._tmpDir = null;
        job._renamed = false;
        job.status = 'done';
        job.result = {
          saved: true,
          alreadySaved: true,
          workId: job.workId,
          subscriptionId: job.subscriptionId,
          workDir: `works/pixiv_${sourceId}`,
          pageCount: pagesOut.length,
          quality: qualities,
          fallbacks: job._fallbacks || [],
          warning: null,
        };
        await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id });
        return;
      }
      await fsp.rename(tmpDir, targetDir);
      job._renamed = true;
      job._tmpDir = null;

      // 触发当前 profile 重扫：让 /api/wallpapers 与 /api/export 立刻出现新 Work（不重启服务）
      let warning = null;
      try {
        await this.api.rescan(this.runtime);
      } catch (err) {
        warning = `rescan_failed: ${err.message || '重扫失败'}`;
        this.warn(`[subscriptions] 作品已落盘但重扫失败：${warning}`);
      }
      await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id });
      job.status = 'done';
      job.result = {
        saved: true,
        alreadySaved: false,
        workId: job.workId,
        subscriptionId: job.subscriptionId,
        workDir: `works/pixiv_${sourceId}`,
        pageCount: pagesOut.length,
        sizeBytes: totalBytes,
        quality: qualities,
        fallbacks: job._fallbacks || [],
        warning,
      };
    } catch (err) {
      job.status = 'failed';
      job.error = this._mapJobError(err);
      if (job._tmpDir && !job._renamed) {
        await fsp.rm(job._tmpDir, { recursive: true, force: true }).catch(() => {});
        job._tmpDir = null;
      }
    } finally {
      job.finishedAt = new Date().toISOString();
      this._bump(job);
      this.activeByWork.delete(job.workId);
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      this._trimJobs();
    }
  }

  /** 标记喜欢/已保存：订阅缓存条目 + preferences（per-profile）；幂等 */
  async _markSaved(subscriptionId, sourceId, meta) {
    const workId = `pixiv:${sourceId}`;
    await this._locked(async () => {
      if (!SUB_ID_RE.test(subscriptionId)) return;
      const now = new Date().toISOString();
      const cache = await this._readCache(subscriptionId);
      if (cache && Array.isArray(cache.works)) {
        let changed = false;
        for (const work of cache.works) {
          if (!work || String(work.sourceId) !== String(sourceId)) continue;
          if (work.liked !== true || work.saved !== true || !work.savedAt || work.savedWorkId !== workId) {
            work.liked = true;
            work.saved = true;
            work.savedAt = work.savedAt || now;
            work.savedWorkId = workId;
            work.thumbnail = work.thumbnail || `/thumbs/${subscriptionId}/${sourceId}${work.xRestrict > 0 || work.r18 === true ? '?includeR18=1' : ''}`;
            changed = true;
          }
        }
        if (changed) await this._writeCache(subscriptionId, cache);
      }
      const prefs = this.runtime.feedStore.snapshot('preferences');
      const likeId = `like:${workId}`;
      const index = prefs.findIndex((item) => item && item.id === likeId);
      const prev = index >= 0 ? prefs[index] : null;
      const entry = {
        ...(prev && typeof prev === 'object' ? prev : {}),
        id: likeId,
        kind: 'like',
        source: 'pixiv',
        sourceId: String(sourceId),
        workId,
        sourceUrl: `https://www.pixiv.net/artworks/${sourceId}`,
        subscriptionId,
        saved: true,
        likedAt: (prev && prev.likedAt) || now,
        savedAt: now,
      };
      if (meta && meta.jobId) entry.jobId = meta.jobId;
      if (index >= 0) prefs[index] = entry;
      else prefs.push(entry);
      await this.runtime.feedStore.set('preferences', prefs);
    });
  }
}
