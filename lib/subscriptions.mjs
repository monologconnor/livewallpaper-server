// 用户订阅服务（每 profile 一个实例）：订阅 CRUD、作品抓取缓存、缩略图代理、喜欢=下载落盘。
//
// 数据布局（profiles/<profileId>/）：
//   subscriptions.json           订阅列表（FeedStore 可写；旧 R33a 空文件/数组直接兼容）
//   preferences.json             喜欢/落盘记录（kind:"like"）
//   subscription-works/<subId>.json  订阅作品缓存（TTL，默认 10 分钟；含内部下载 URL，API 不透出）
//   thumbs/<subId>__<sourceId>.bin   缩略图代理缓存（服务端抓取后本地缓存，不泄露 Cookie 给前端）
//
// 多来源：订阅 source 支持 pixiv / kemono（适配器来自 lib/sources/{pixiv,kemono}.mjs，经 registry 注册）。
// 喜欢 = 仅本地落盘（不调用来源站点的 like/收藏）：把作品所有可播放页下载到当前 profile 的 roots[0]
// 下的 works/<adapter.workDirFor()>/（Pixiv: pixiv_<illustId>；Kemono: kemono_<service>_<postId>），
// 写 work.json 后重命名为正式目录，再触发当前 profile 重扫，使 /api/wallpapers 与 /api/export 立即出现该 Work。
// 临时目录在 works/ 下以 .tmp-<workDir>-<jobId> 开头；扫描器忽略 . 开头目录；失败清理临时目录，不留下半成品作品。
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
import { ArchiveError, extractZipImages, extractZipImagesToDir, compareArchiveNames } from './zip-archive.mjs';

function runtimeAlive(service, job) { return service && job && job.status === 'running'; }

const SUB_ID_RE = /^sub_[0-9a-f]{12}$/;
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

/** 订阅 id：由 source:target 稳定派生（同一目标重复添加/删除后再加仍是同一个 id） */
export function makeSubscriptionId(source, target) {
  if (target === undefined) { target = source; source = 'pixiv'; }
  return `sub_${crypto.createHash('sha1').update(`${source}:${target}`, 'utf8').digest('hex').slice(0, 12)}`;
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
   * @param {{api:any, runtime:any, adapters:Map<string,any>|Record<string,any>, warn?:(msg:string)=>void}} options
   */
  constructor({ api, runtime, adapters, warn = console.warn }) {
    this.api = api;
    this.runtime = runtime;
    this.adapters = adapters instanceof Map ? adapters : new Map(Object.entries(adapters || {}));
    this.warn = typeof warn === 'function' ? warn : console.warn;
    this.profileDir = api.registry.profileDirPath(runtime.profileId);
    this.cacheDir = path.join(this.profileDir, 'subscription-works');
    this.thumbsDir = path.join(this.profileDir, 'thumbs');
    // R60：保存任务/队列持久化（同 profile 数据目录；仅安全字段，不含上游 URL/Cookie/token）
    this.jobsFile = path.join(this.profileDir, 'saved-jobs.json');
    this._persistTail = Promise.resolve();
    this._persistTimer = null;
    this._persistPending = false;

    const env = process.env;
    // R59：队列默认上限 20→200（1..1000），保留 PIXIV_SAVE_QUEUE_MAX 兼容；每 profile 仍默认 1 个活跃任务
    this.maxQueue = envInt(env, 'SAVE_QUEUE_MAX', envInt(env, 'PIXIV_SAVE_QUEUE_MAX', 200, 1, 1000), 1, 1000);

    /** @type {Map<string, any>} jobId -> job（进程内；最近的保留，旧的裁剪） */
    this.jobs = new Map();
    /** @type {Map<string, any>} workId -> active job */
    this.activeByWork = new Map();
    /** @type {Map<string, any>} workId -> 最近一次任务（含失败状态，供作品列表展示 saveState/error/progress） */
    this.lastJobByWork = new Map();
    /** @type {any[]} R59 显式等待队列（FIFO；不含正在运行的 activeJob） */
    this.queue = [];
    /** @type {any|null} 当前运行任务（每 profile 默认并发 1） */
    this.activeJob = null;
    /** @type {Map<string, Promise<any>>} 同一订阅并发 sync 合并 */
    this._syncing = new Map();
  }

  /** 等待中任务数（含运行中） */
  get pendingCount() {
    return this.queue.length + (this.activeJob ? 1 : 0);
  }

  /** 取来源适配器；未知/未启用 → 503 source_unavailable */
  _adapter(source) {
    const key = cleanText(source).toLowerCase() || 'pixiv';
    const adapter = this.adapters.get(key);
    if (!adapter) throw new HttpError(503, 'source_unavailable', `服务端未启用来源适配器：${key}`);
    return adapter;
  }

  /** 目标信息（供适配器使用）：Pixiv {target,userId}；Kemono {target,userId,service} */
  _targetInfo(sub) {
    const info = { target: String(sub.target ?? ''), userId: String(sub.userId ?? sub.target ?? '') };
    if (sub.service) info.service = sub.service;
    return info;
  }

  _sourceSubId(sub) {
    return String(sub.userId ?? sub.target ?? '');
  }

  /** 按来源读取限额/TTL：环境变量前缀与默认值来自适配器 limits（PIXIV_* / KEMONO_*），核心不写死来源名 */
  _limitsFor(source) {
    const env = process.env;
    const adapter = this.adapters.get(source);
    const base = adapter?.limits || {};
    const prefix = base.envPrefix || String(source || 'main').toUpperCase();
    return {
      cacheTtlMs: envInt(env, `${prefix}_CACHE_TTL_MS`, base.cacheTtlMs ?? 600000, 0, 86400000),
      maxPages: envInt(env, `${prefix}_MAX_PAGES`, base.maxPages ?? 200, 1, 5000),
      maxPageBytes: envInt(env, `${prefix}_MAX_PAGE_BYTES`, base.maxPageBytes ?? 50 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
      maxThumbBytes: envInt(env, `${prefix}_MAX_THUMB_BYTES`, base.maxThumbBytes ?? 5 * 1024 * 1024, 1024, 100 * 1024 * 1024),
      // R58：图包 zip/cbz 下载/解压限额（Pawchive 真实 78.8MB zip / 40 图 75MB → 默认允许）
      // R61.9：大图包（真实 1.59GB/730 图）默认放行；包体 2GiB/上限 8GiB、解压 2GiB/上限 16GiB、条目 2000/上限 200000、超时 30min/上限 6h
      maxArchiveBytes: envInt(env, `${prefix}_MAX_ARCHIVE_BYTES`, base.maxArchiveBytes ?? 2 * 1024 * 1024 * 1024, 1024, 8 * 1024 * 1024 * 1024),
      maxArchiveEntries: envInt(env, `${prefix}_MAX_ARCHIVE_ENTRIES`, base.maxArchiveEntries ?? 2000, 1, 200000),
      maxArchiveUncompressedBytes: envInt(env, `${prefix}_MAX_ARCHIVE_UNCOMPRESSED_BYTES`, base.maxArchiveUncompressedBytes ?? 2 * 1024 * 1024 * 1024, 1024, 16 * 1024 * 1024 * 1024),
      archiveTimeoutMs: envInt(env, `${prefix}_ARCHIVE_TIMEOUT_MS`, base.archiveTimeoutMs ?? 30 * 60 * 1000, 1000, 6 * 60 * 60 * 1000),
      archiveDiskReserveBytes: envInt(env, `${prefix}_ARCHIVE_DISK_RESERVE_BYTES`, base.archiveDiskReserveBytes ?? 64 * 1024 * 1024, 0, 1024 * 1024 * 1024 * 1024),
    };
  }

  _workIdFor(sub, sourceId) {
    return this._adapter(sub.source || 'pixiv').workIdFor(this._targetInfo(sub), sourceId);
  }

  _workDirFor(sub, sourceId) {
    return this._adapter(sub.source || 'pixiv').workDirFor(this._targetInfo(sub), sourceId);
  }

  _sourceUrlFor(sub, sourceId) {
    const adapter = this._adapter(sub.source || 'pixiv');
    if (typeof adapter.sourceUrlFor === 'function') return adapter.sourceUrlFor(this._targetInfo(sub), sourceId);
    return '';
  }

  _isValidSourceId(source, sourceId) {
    const adapter = this._adapter(source);
    if (typeof adapter.isValidSourceId === 'function') return adapter.isValidSourceId(sourceId);
    return /^\d{1,20}$/.test(String(sourceId ?? ''));
  }

  _adapterResolveCreator(adapter, targetInfo) {
    const fn = adapter.resolveCreator || adapter.resolveUser;
    if (typeof fn !== 'function') throw new HttpError(503, 'source_unavailable', `来源适配器 ${adapter.id} 未实现 resolveCreator`);
    return fn.call(adapter, targetInfo);
  }

  _adapterListWorks(adapter, targetInfo) {
    const fn = adapter.listWorks || adapter.fetchWorks;
    if (typeof fn !== 'function') throw new HttpError(503, 'source_unavailable', `来源适配器 ${adapter.id} 未实现 listWorks`);
    return fn.call(adapter, targetInfo);
  }

  _adapterGetWorkDetail(adapter, targetInfo, sourceId, opts) {
    const fn = adapter.getWorkDetail || adapter.fetchWorkDetail;
    if (typeof fn !== 'function') throw new HttpError(503, 'source_unavailable', `来源适配器 ${adapter.id} 未实现 getWorkDetail`);
    return fn.call(adapter, targetInfo, sourceId, opts);
  }

  _adapterDownload(adapter, url, options) {
    const fn = adapter.downloadAsset || adapter.downloadBinary;
    if (typeof fn !== 'function') throw new HttpError(503, 'source_unavailable', `来源适配器 ${adapter.id} 未实现 downloadAsset`);
    return fn.call(adapter, url, options);
  }

  /** R61.9：流式下载图包到临时文件（适配器未实现时返回 null，由调用方回退既有缓冲路径） */
  _adapterDownloadArchive(adapter, url, options) {
    const fn = adapter.downloadArchiveToFile || adapter.downloadArchive;
    if (typeof fn !== 'function') return null;
    return fn.call(adapter, url, options);
  }

  /** R61.9：磁盘预检（statfs 可用字节 < 需求+预留 → 507 disk_full；不支持 statfs 时跳过，靠 ENOSPC 兜底） */
  async _ensureDiskSpace(dir, neededBytes, reserveBytes, label) {
    const need = Math.max(0, Number(neededBytes) || 0) + Math.max(0, Number(reserveBytes) || 0);
    let st;
    try { st = await fsp.statfs(dir); } catch { return; }
    const free = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(free)) return;
    if (free < need) {
      throw new HttpError(507, 'disk_full', `磁盘空间不足${label ? `（${label}）` : ''}：至少需要 ${need} 字节可用，当前 ${Math.max(0, Math.floor(free))} 字节`);
    }
  }

  /** 按注册顺序尝试所有适配器的 parseTarget；返回 {source, adapter, parsed} 或抛出最具体的错误 */
  _parseWithAdapters(input, body = {}) {
    const raw = typeof input === 'number' && Number.isInteger(input) && input > 0
      ? String(input)
      : typeof input === 'string' ? input.trim() : '';
    if (!raw) throw badRequest('invalid_target', '请填写订阅链接或 ID');
    let specificError = null;
    for (const [source, adapter] of this.adapters) {
      try {
        const parsed = adapter.parseTarget(raw, body);
        return { source, adapter, parsed };
      } catch (err) {
        if (err instanceof HttpError && ['invalid_post_url', 'unsupported_service'].includes(err.code)) specificError = specificError || err;
        // 其它 invalid_target / 不匹配当前来源的错误：继续尝试下一个适配器
      }
    }
    if (specificError) throw specificError;
    throw badRequest('invalid_target', '无法识别订阅目标：请填写 Pixiv 用户 ID/主页链接，或 Kemono 创作者主页链接（如 https://kemono.cr/patreon/user/146566587）');
  }

  /** 服务端解析入口（POST /api/subscriptions/parse）：离线识别来源并规范化 target，不访问上游 */
  parseInput(input, body = {}) {
    const detected = this._parseWithAdapters(input, body);
    const { source, adapter, parsed } = detected;
    const service = parsed.service ? String(parsed.service).toLowerCase() : undefined;
    const result = {
      ok: true,
      source,
      sourceName: adapter.name,
      displayName: adapter.displayName || adapter.name,
      target: String(parsed.target ?? parsed.userId ?? ''),
      userId: String(parsed.userId ?? parsed.target ?? ''),
      capabilities: Array.isArray(adapter.capabilities) ? [...adapter.capabilities] : [],
    };
    if (service) {
      result.service = service;
      result.serviceName = typeof adapter.serviceDisplayName === 'function' ? adapter.serviceDisplayName(service) : service;
    }
    return result;
  }

  async init() {
    await fsp.mkdir(this.cacheDir, { recursive: true });
    await fsp.mkdir(this.thumbsDir, { recursive: true });
    await this._loadPersistedJobs();
  }

  // ---------------------------------------------------------------- R60：任务/队列持久化与重启恢复

  _sanitizePersistedText(value, max = 500) {
    return String(value ?? '').replace(/https?:\/\/[^\s"'<>]+/gi, '[url]').slice(0, max);
  }

  _persistedJobRecord(job, { active = false } = {}) {
    // 仅持久化安全字段：不保存 _item（含上游原图/zip 地址）、不保存 Cookie/token/密码；恢复执行时重新取详情。
    const progress = JSON.parse(JSON.stringify(job.progress || { done: 0, total: 0, phase: 'pages' }));
    const result = job.result ? JSON.parse(JSON.stringify(job.result)) : null;
    if (result && typeof result.warning === 'string') result.warning = this._sanitizePersistedText(result.warning);
    let error = null;
    if (job.error && typeof job.error === 'object') {
      error = { code: job.error.code || 'save_failed', message: this._sanitizePersistedText(job.error.message || '保存失败', 300) };
      if (job.error.causeCode) error.causeCode = String(job.error.causeCode).slice(0, 80);
    }
    return {
      id: job.id,
      subscriptionId: job.subscriptionId,
      source: job.source || 'pixiv',
      sourceId: String(job.sourceId ?? ''),
      workId: job.workId,
      title: this._sanitizePersistedText(job.title || '', 200),
      author: this._sanitizePersistedText(job.author || '', 120),
      hasArchives: job.hasArchives === true,
      repair: job._forceRepair === true,
      allowR18: job._allowR18 === true,
      status: active ? 'running' : job.status,
      progress,
      receivedBytes: Math.max(0, Number(job.receivedBytes) || 0),
      createdAt: job.createdAt || null,
      updatedAt: job.updatedAt || null,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      error,
      result,
    };
  }

  _buildPersistSnapshot() {
    const records = [];
    const seen = new Set();
    const addActive = (job) => {
      if (!job || seen.has(job.id)) return;
      if (job.status !== 'queued' && job.status !== 'running') return;
      if (job._cancelRequested && job.status === 'queued') return;
      seen.add(job.id);
      // 排队/运行中按执行顺序保存（运行中记为 queued 语义以便重启恢复执行；被取消请求中的 running 也恢复重跑安全）
      records.push(this._persistedJobRecord(job, { active: job.status === 'running' }));
    };
    addActive(this.activeJob);
    for (const job of this.queue) addActive(job);
    const terminal = Array.from(this.jobs.values())
      .filter((job) => job && !seen.has(job.id) && ['done', 'failed', 'canceled'].includes(job.status))
      .sort((a, b) => String(b.finishedAt || b.updatedAt || '').localeCompare(String(a.finishedAt || a.updatedAt || '')))
      .slice(0, 100);
    for (const job of terminal) {
      if (seen.has(job.id)) continue;
      seen.add(job.id);
      records.push(this._persistedJobRecord(job, { active: false }));
    }
    return { version: 1, savedAt: new Date().toISOString(), activeJobId: this.activeJob ? this.activeJob.id : null, jobs: records };
  }

  _persistJobsNow() {
    this._persistPending = false;
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null; }
    this._persistTail = this._persistTail.then(async () => {
      if (this.runtime.removed) return;
      try {
        await writeJsonAtomic(this.jobsFile, this._buildPersistSnapshot());
      } catch (err) {
        // 写盘失败只 warn，不影响正在执行的任务（下个阶段会再次尝试）
        this.warn(`[subscriptions] 保存任务持久化失败（不影响任务执行）：${err?.message || err}`);
      }
    }).catch((err) => { this.warn(`[subscriptions] 保存任务持久化队列异常：${err?.message || err}`); });
    return this._persistTail;
  }

  /** immediate=true：任务状态/阶段变化/终态立即落盘；否则节流 ~500ms（字节/页进度用） */
  _schedulePersistJobs({ immediate = false } = {}) {
    if (this.runtime.removed) return;
    if (immediate) { this._persistJobsNow(); return; }
    if (this._persistTimer) return;
    this._persistPending = true;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persistJobsNow();
    }, 500);
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref();
  }

  async _loadPersistedJobs() {
    let raw;
    try {
      raw = await fsp.readFile(this.jobsFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      this.warn(`[subscriptions] 读取保存任务持久化文件失败，忽略并继续启动：${err?.message || err}`);
      return;
    }
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.jobs)) {
      // 损坏/截断文件容错：备份为 .corrupt-<时间戳>，不阻塞启动、不崩溃
      const backup = `${this.jobsFile}.corrupt-${Date.now()}`;
      try { await fsp.rename(this.jobsFile, backup); this.warn(`[subscriptions] 保存任务持久化文件损坏，已备份为 ${path.basename(backup)} 并忽略`); } catch (err) { this.warn(`[subscriptions] 保存任务持久化文件损坏，忽略失败（${err?.message || err}）`); }
      return;
    }
    const now = new Date().toISOString();
    const terminalRecords = [];
    let recoveredActive = 0;
    for (const rec of parsed.jobs) {
      if (!rec || typeof rec !== 'object') continue;
      if (typeof rec.id !== 'string' || !JOB_ID_RE.test(rec.id)) continue;
      if (typeof rec.subscriptionId !== 'string' || !SUB_ID_RE.test(rec.subscriptionId)) continue;
      const source = cleanText(rec.source) || 'pixiv';
      const sourceId = String(rec.sourceId ?? '');
      const workId = cleanText(rec.workId) || `${source}:${sourceId}`;
      if (!sourceId || !workId) continue;
      const progress = rec.progress && typeof rec.progress === 'object' ? rec.progress : { done: 0, total: 0, phase: 'pages' };
      const safeProgress = { done: Number(progress.done) || 0, total: Number(progress.total) || 0, phase: typeof progress.phase === 'string' ? progress.phase : 'pages', doneBytes: Number(progress.doneBytes) || 0, totalBytes: Number(progress.totalBytes) || 0, archiveIndex: Number(progress.archiveIndex) || 0, archiveCount: Number(progress.archiveCount) || 0, ...(Number.isFinite(Number(progress.archiveImageCount)) ? { archiveImageCount: Number(progress.archiveImageCount) } : {}) };
      const activeStatus = rec.status === 'queued' || rec.status === 'running';
      if (activeStatus) {
        const job = {
          id: rec.id, subscriptionId: rec.subscriptionId, source, sourceId, workId,
          title: this._sanitizePersistedText(rec.title || '', 200), author: this._sanitizePersistedText(rec.author || '', 120),
          hasArchives: rec.hasArchives === true, status: 'queued', progress: safeProgress, receivedBytes: Number(rec.receivedBytes) || 0,
          createdAt: rec.createdAt || now, updatedAt: now, startedAt: null, finishedAt: null, error: null, result: null,
          _item: { source, sourceId, id: workId, title: rec.title || '', author: rec.author || '', hasArchives: rec.hasArchives === true, pages: [], archives: [] },
          _allowR18: rec.allowR18 === true, _forceRepair: rec.repair === true, _tmpDir: null, _renamed: false, _backupDir: null,
          _cancelRequested: false, _canceling: false, _committing: false, _controller: new AbortController(), _controllerUsed: false, _recovered: true,
        };
        // 同一 jobId 不重复（损坏/手工编辑容错）
        if (this.jobs.has(job.id)) continue;
        this.jobs.set(job.id, job);
        if (!this.activeByWork.has(job.workId)) this.activeByWork.set(job.workId, job);
        this.lastJobByWork.set(job.workId, job);
        this.queue.push(job);
        recoveredActive += 1;
      } else if (['done', 'failed', 'canceled'].includes(rec.status)) {
        terminalRecords.push(rec);
      }
    }
    // 终态记录保留最近 100 条（供旧 jobId 轮询；done 的作品文件已在磁盘，不重跑/不重复下载）
    terminalRecords.sort((a, b) => String(b.finishedAt || b.updatedAt || '').localeCompare(String(a.finishedAt || a.updatedAt || '')));
    for (const rec of terminalRecords.slice(0, 100)) {
      if (this.jobs.has(rec.id)) continue;
      const job = {
        id: rec.id, subscriptionId: rec.subscriptionId, source: cleanText(rec.source) || 'pixiv', sourceId: String(rec.sourceId ?? ''), workId: cleanText(rec.workId) || `${cleanText(rec.source) || 'pixiv'}:${rec.sourceId}`,
        title: this._sanitizePersistedText(rec.title || '', 200), author: this._sanitizePersistedText(rec.author || '', 120), hasArchives: rec.hasArchives === true,
        status: rec.status, progress: rec.progress && typeof rec.progress === 'object' ? rec.progress : { done: 0, total: 0 },
        receivedBytes: Number(rec.receivedBytes) || 0, createdAt: rec.createdAt || null, updatedAt: rec.updatedAt || null, startedAt: rec.startedAt || null, finishedAt: rec.finishedAt || null,
        error: rec.error && typeof rec.error === 'object' ? { ...rec.error } : null,
        result: rec.result && typeof rec.result === 'object' ? rec.result : null,
        _item: null, _allowR18: rec.allowR18 === true, _forceRepair: rec.repair === true, _tmpDir: null, _renamed: false, _backupDir: null,
        _cancelRequested: false, _canceling: false, _committing: false, _controller: new AbortController(), _controllerUsed: false, _recovered: true,
      };
      this.jobs.set(job.id, job);
    }
    if (recoveredActive > 0) {
      this.warn(`[subscriptions] 从 ${path.basename(this.jobsFile)} 恢复 ${recoveredActive} 个未完成保存任务并重新排队执行（同 jobId）`);
      this._schedulePersistJobs({ immediate: true });
      // 启动恢复：按持久化顺序继续排队；运行中的任务重新执行（_runJob 会先清理该作品遗留 .tmp/.bak，再重新取详情下载/修复）
      this._scheduleNext();
    }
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

  /** 对外订阅视图：补 sourceName/displayName/avatarUrl/syncState/state/worksCount（不泄漏内部路径/凭证） */
  _subView(sub) {
    const syncing = this._syncing.has(sub.id);
    const state = syncing ? 'syncing' : sub.lastError ? 'error' : sub.lastSyncAt ? 'ready' : 'idle';
    const source = sub.source || 'pixiv';
    const adapter = this.adapters.get(source);
    const info = this._targetInfo(sub);
    const fallbackName = typeof adapter?.creatorFallbackName === 'function'
      ? adapter.creatorFallbackName(info)
      : `${adapter?.name || source} 用户 ${sub.target}`;
    const view = {
      id: sub.id,
      source,
      sourceName: adapter?.name || source,
      target: sub.target,
      userId: sub.userId || sub.target,
      name: sub.name || null,
      displayName: sub.displayName || sub.user?.name || fallbackName,
      // 头像也只给服务端代理地址（不向前端暴露上游 URL / Cookie）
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
    if (sub.service) {
      view.service = sub.service;
      view.serviceName = typeof adapter?.serviceDisplayName === 'function' ? adapter.serviceDisplayName(sub.service) : sub.service;
    }
    if (sub.followState) view.followState = sub.followState;
    if (sub.followVisibility) view.followVisibility = sub.followVisibility;
    return view;
  }

  sourceStatus() {
    const out = {};
    for (const [id, adapter] of this.adapters) {
      if (typeof adapter.status === 'function') {
        out[id] = { ...adapter.status() };
      } else {
        out[id] = { available: true, authConfigured: typeof adapter.authConfigured === 'function' ? adapter.authConfigured() === true : false };
      }
    }
    return out;
  }

  list() {
    const items = this._subs().filter((item) => item && !item.hidden && !item.virtualBookmarks).map((item) => this._subView(item));
    return { schema: 1, readonly: false, total: items.length, items, sourceStatus: this.sourceStatus() };
  }

  get(id) {
    return { subscription: this._subView(this._requireSub(id)) };
  }

  async create(body) {
    if (!isPlainObject(body)) throw badRequest('invalid_body', '请求体必须是 JSON 对象');
    // 旧调用兼容：未给 source 时，若给了 input/url 则自动识别来源；否则默认 Pixiv（纯数字 target 也按 Pixiv）
    let source = cleanText(body.source).toLowerCase();
    let adapter = null;
    let parsed = null;
    if (!source && (body.input !== undefined || body.url !== undefined)) {
      const detected = this._parseWithAdapters(body.input !== undefined ? body.input : body.url, body);
      source = detected.source;
      adapter = detected.adapter;
      parsed = detected.parsed;
    } else {
      source = source || 'pixiv';
      if (!this.adapters.has(source)) {
        throw badRequest('unsupported_source', `不支持的来源：${source}（当前支持：${[...this.adapters.keys()].join(', ')}）`);
      }
      adapter = this._adapter(source);
      const rawTarget = body.target !== undefined && body.target !== null && body.target !== '' ? body.target
        : (body.url !== undefined && body.url !== null && body.url !== '' ? body.url : body.input);
      const hasServiceUser = body.service !== undefined && body.userId !== undefined && body.service !== null && body.userId !== null && body.service !== '' && body.userId !== '';
      if ((rawTarget === undefined || rawTarget === null || rawTarget === '') && !hasServiceUser) {
        throw badRequest('invalid_target', `请填写 target（${adapter.name} 创作者/用户 ID、链接或 service:userId）`);
      }
      parsed = adapter.parseTarget(rawTarget === undefined || rawTarget === '' ? null : rawTarget, body);
    }
    const target = String(parsed.target ?? parsed.userId ?? '');
    const userId = String(parsed.userId ?? target);
    const service = parsed.service ? String(parsed.service).toLowerCase() : undefined;
    const label = normalizeSubName(body.name);
    const intervalMin = body.intervalMin === undefined ? DEFAULT_INTERVAL_MIN : validateIntervalMin(body.intervalMin);
    let enabled = true;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw badRequest('invalid_enabled', 'enabled 必须是布尔值');
      enabled = body.enabled;
    }
    const targetInfo = { target, userId, ...(service ? { service } : {}) };

    // 网络解析放在锁外，避免阻塞同 profile 的其它请求
    const user = await this._adapterResolveCreator(adapter, targetInfo);

    return this._locked(async () => {
      const subs = this._subs();
      const existing = subs.find((item) => item && (item.source || 'pixiv') === source && String(item.target) === target);
      if (existing) {
        const err = new HttpError(409, 'already_subscribed', `已订阅该${adapter.name || source}创作者（订阅 id=${existing.id}）`);
        err.details = { existingId: existing.id };
        throw err;
      }
      const now = new Date().toISOString();
      const id = makeSubscriptionId(source, target);
      if (subs.some((item) => item && item.id === id)) {
        const err = new HttpError(409, 'already_subscribed', `订阅 id 冲突：${id}`);
        err.details = { existingId: id };
        throw err;
      }
      const entry = {
        id,
        source,
        target,
        userId,
        ...(service ? { service } : {}),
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

  /** R61.2：按关注列表用户信息直接创建/启用 Pixiv 订阅（不发网络解析，用于 import/sync/follow） */
  async ensurePixivSubscription(user, { enable = true } = {}) {
    const userId = String(user?.userId ?? user?.id ?? '').replace(/^0+(?=\d)/, '');
    if (!/^\d{1,20}$/.test(userId)) throw badRequest('invalid_user_id', '非法 Pixiv 用户 ID');
    return this._locked(async () => {
      const subs = this._subs();
      let sub = subs.find((x) => x && x.source === 'pixiv' && String(x.target) === userId && !x.virtualBookmarks);
      let created = false; let enabledChanged = false;
      if (!sub) {
        const now = new Date().toISOString();
        sub = { id: makeSubscriptionId('pixiv', userId), source: 'pixiv', target: userId, userId, name: null, displayName: cleanText(user?.name) || `Pixiv 用户 ${userId}`, avatarUrl: cleanText(user?.avatarUrl) || null, user: { id: userId, name: cleanText(user?.name) || `Pixiv 用户 ${userId}`, avatar: cleanText(user?.avatarUrl) || null }, enabled: enable !== false, intervalMin: DEFAULT_INTERVAL_MIN, lastSyncAt: null, lastError: null, worksCount: null, createdAt: now, updatedAt: now, followState: 'following' };
        subs.push(sub); created = true;
      } else {
        let changed = false;
        if (enable !== false && sub.enabled === false) { sub.enabled = true; enabledChanged = true; changed = true; }
        if (sub.followState !== 'following') { sub.followState = 'following'; changed = true; }
        if (user?.name && sub.displayName !== user.name) { sub.displayName = user.name; sub.user = { ...(sub.user || {}), id: userId, name: user.name }; changed = true; }
        if (user?.avatarUrl && sub.avatarUrl !== user.avatarUrl) { sub.avatarUrl = user.avatarUrl; sub.user = { ...(sub.user || {}), avatar: user.avatarUrl }; changed = true; }
        if (changed) { sub.updatedAt = new Date().toISOString(); await this.runtime.feedStore.set('subscriptions', subs); }
      }
      if (created) await this.runtime.feedStore.set('subscriptions', subs);
      return { created, enabledChanged, subscription: this._subView(sub) };
    });
  }

  /** R61.2：外部取关/App 取关停用本地订阅（保留订阅/文件/缓存，不删除） */
  async setPixivFollowState(rawUserId, enabled, followState = enabled ? 'following' : 'unfollowed') {
    const userId = String(rawUserId ?? '').replace(/^0+(?=\d)/, '');
    return this._locked(async () => {
      const subs = this._subs();
      const sub = subs.find((x) => x && x.source === 'pixiv' && String(x.target) === userId && !x.virtualBookmarks);
      if (!sub) return { subscription: null, enabledChanged: false };
      const changed = sub.enabled !== enabled || sub.followState !== followState;
      sub.enabled = enabled; sub.followState = followState;
      if (changed) { sub.updatedAt = new Date().toISOString(); await this.runtime.feedStore.set('subscriptions', subs); }
      return { subscription: this._subView(sub), enabledChanged: changed };
    });
  }

  /** R61.2：我的收藏虚拟订阅保存（复用现有 queue/job/落盘/rescan/持久化/取消喜欢全管线） */
  async likeBookmark(subscriptionId, rawIllustId) {
    const illustId = String(rawIllustId ?? '').replace(/^0+(?=\d)/, '');
    if (!/^\d{1,20}$/.test(illustId)) throw new HttpError(400, 'invalid_work_id', '非法 Pixiv 作品 id');
    const sub = this._findSub(subscriptionId);
    if (!sub || sub.virtualBookmarks !== true) throw notFound('subscription_not_found', '没有该收藏虚拟订阅');
    const adapter = this._adapter('pixiv');
    const targetInfo = this._targetInfo(sub);
    const workId = adapter.workIdFor(targetInfo, illustId);
    const dirName = adapter.workDirFor(targetInfo, illustId);
    const { rootAbs } = this._resolveLibraryRoot();
    await this._checkRootWritable(rootAbs);
    const { targetDir } = this._workPaths(rootAbs, dirName);
    const active = this.activeByWork.get(workId);
    if (active) {
      return { saved: false, alreadySaved: false, alreadySaving: true, repair: active._forceRepair === true, saveState: active.status === 'queued' ? 'queued' : 'downloading', progress: JSON.parse(JSON.stringify(active.progress)), workId, subscriptionId, inLibrary: false, jobId: active.id, job: this._publicJob(active), virtual: true };
    }
    const existing = await this._inspectExisting(illustId, targetDir, workId, 'pixiv');
    if (existing.exists) {
      if (!existing.valid) throw new HttpError(409, 'work_dir_conflict', `目标目录 works/${dirName} 已存在但不是同一作品（${existing.reason || '内容不符'}），为保护已有文件未覆盖`);
      if (!this.runtime.state.wallpapers.has(workId)) { try { await this.api.rescan(this.runtime); } catch { /* ignore */ } }
      await this._markSaved(subscriptionId, illustId, {});
      const total = Number(this.runtime.state.wallpapers.get(workId)?.pageCount) || null;
      return { saved: true, alreadySaved: true, alreadySaving: false, repair: false, saveState: 'saved', workId, subscriptionId, inLibrary: true, progress: total ? { done: total, total } : null, jobId: null, job: null, virtual: true };
    }
    const fresh = await this._adapterGetWorkDetail(adapter, targetInfo, illustId, { author: sub.displayName });
    const limits = this._limitsFor('pixiv');
    if (fresh.illustType === 2 || fresh.workType === 'ugoira') throw new HttpError(400, 'unsupported_work', '暂不支持保存 Pixiv 动图（ugoira）作品');
    if (!fresh.supported || !Array.isArray(fresh.pages) || fresh.pages.length === 0) throw new HttpError(400, 'unsupported_work', `该作品暂不可保存（${fresh.unsupportedReason || '页面不可用'}）`);
    if (fresh.pages.length > limits.maxPages) throw new HttpError(400, 'too_many_pages', `作品页数 ${fresh.pages.length} 超过上限 ${limits.maxPages}`);
    if (this.pendingCount >= this.maxQueue) throw new HttpError(429, 'save_queue_full', `保存队列已满（上限 ${this.maxQueue}），请稍后再试`);
    const item = { ...fresh, id: workId, subscriptionId };
    const job = this._enqueueJob({ subscriptionId, item, allowR18: true });
    return { saved: false, alreadySaved: false, alreadySaving: false, saveState: 'queued', progress: JSON.parse(JSON.stringify(job.progress)), workId, subscriptionId, inLibrary: false, jobId: job.id, job: this._publicJob(job), virtual: true };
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
    const previewPrefix = `preview__${subId}__`;
    await Promise.all(entries.filter((name) => name.startsWith(prefix) || name.startsWith(avatarPrefix) || name.startsWith(previewPrefix)).map((name) => fsp.rm(path.join(this.thumbsDir, name), { force: true }).catch(() => {})));
  }

  _likes() {
    const prefs = this.runtime.feedStore.snapshot('preferences');
    const map = new Map();
    for (const item of prefs) {
      if (item && item.kind === 'like' && item.sourceId !== undefined) {
        const key = item.workId ? String(item.workId) : `${item.source || 'pixiv'}:${item.sourceId}`;
        map.set(key, item);
      }
    }
    return map;
  }

  _isR18(work) {
    return work.xRestrict > 0 || work.r18 === true || work.isR18 === true;
  }

  _enrichWorks(works, subId, oldCache, likes, sub = null) {
    const oldMap = new Map();
    for (const item of oldCache?.works || []) {
      if (item && item.sourceId !== undefined) oldMap.set(`${item.source || 'pixiv'}:${item.sourceId}`, item);
    }
    const info = sub || this._findSub(subId) || {};
    const source = info.source || 'pixiv';
    return works.map((work) => {
      const workSource = work.source || source;
      const workId = work.id || `${workSource}:${work.sourceId}`;
      const prev = oldMap.get(`${workSource}:${work.sourceId}`);
      const like = likes.get(workId);
      const indexed = this.runtime.state.wallpapers.get(workId);
      const inLibraryEntry = !!(indexed && indexed.type === 'Work' && indexed.source === workSource && String(indexed.sourceId) === String(work.sourceId));
      const liked = prev?.liked === true || like?.saved === true || inLibraryEntry;
      const saved = prev?.saved === true || like?.saved === true || inLibraryEntry;
      const r18 = work.xRestrict > 0 || work.r18 === true || work.isR18 === true;
      // R58：已补齐图包的已保存作品，重新同步/重启后保留 archiveIncluded/pageCount/archivesIncluded（来自上一缓存或磁盘索引 work.json）。
      const freshArchives = Array.isArray(work.archives) ? work.archives : [];
      const doneInfo = (indexed?.archiveIncluded === true ? indexed : (prev?.archiveIncluded === true ? prev : null));
      const doneNames = Array.isArray(doneInfo?.archivesIncluded) ? doneInfo.archivesIncluded.map((x) => x && x.name).filter(Boolean) : [];
      const archivesCovered = doneInfo && freshArchives.every((a) => doneNames.includes(a.name));
      const archiveIncluded = Boolean(saved && doneInfo && archivesCovered);
      const archivedPageCount = archiveIncluded ? (Number(doneInfo.pageCount) || Number(work.pageCount) || 0) : Number(work.pageCount) || 0;
      return {
        ...work,
        id: workId,
        source: workSource,
        author: work.author || info.displayName || info.user?.name || null,
        authorId: work.authorId || info.userId || null,
        subscriptionId: subId,
        isR18: r18,
        thumbnail: `/thumbs/${subId}/${work.sourceId}${r18 ? '?includeR18=1' : ''}`,
        liked,
        saved,
        savedAt: saved ? (like?.savedAt || prev?.savedAt || null) : null,
        savedWorkId: saved ? (like?.workId || prev?.savedWorkId || workId) : null,
        archiveIncluded,
        archivesIncluded: archiveIncluded && Array.isArray(doneInfo?.archivesIncluded) ? doneInfo.archivesIncluded : [],
        archiveCount: freshArchives.length || prev?.archiveCount || 0,
        pageCount: archivedPageCount,
        supported: work.supported !== false && (archivedPageCount > 0 || freshArchives.length > 0),
        unsupportedReason: work.supported !== false && (archivedPageCount > 0 || freshArchives.length > 0) ? null : work.unsupportedReason,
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

  // ---------------------------------------------------------------- 同步（按来源适配器抓取作品）与浏览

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
    // R58：确保该 profile 的本地 Work 索引已初始化（用于 saved/旧作品图包修复判定；已扫描时立即返回）
    if (this.api && typeof this.api.ensureScanned === 'function') {
      try { await this.api.ensureScanned(this.runtime); } catch { /* 扫描失败不阻止同步；like 仍按目录兜底 */ }
    }
    const source = sub.source || 'pixiv';
    const adapter = this._adapter(source);
    const targetInfo = this._targetInfo(sub);
    const oldCache = await this._readCache(id);
    try {
      // R61.13：creator 资料与作品列表并行请求；任一失败仍由下方 catch 统一记录 lastError / 抛出
      const [user, fetched] = await Promise.all([
        Promise.resolve().then(() => this._adapterResolveCreator(adapter, targetInfo)),
        Promise.resolve().then(() => this._adapterListWorks(adapter, targetInfo)),
      ]);
      const likes = this._likes();
      const works = this._enrichWorks(fetched.works, id, oldCache, likes, sub);
      const fetchedAt = new Date().toISOString();
      const cache = {
        schema: 1,
        archiveSchema: 2, // R58：work 缓存包含 archives[]/直出去重元数据；旧缓存（无此字段）首次 works 自动重同步一次
        subscriptionId: id,
        source,
        site: adapter.site || null, // Kemono/Pawchive 站点模式（旧站 kemono / 新站 pawchive）；旧缓存无此字段会触发升级后自动重同步
        target: sub.target,
        ...(sub.service ? { service: sub.service } : {}),
        ...(sub.userId ? { userId: sub.userId } : {}),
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
      throw new HttpError(502, 'upstream_error', `同步订阅失败：${String(err?.message || '未知错误').slice(0, 200)}`);
    }
  }

  /**
   * 浏览订阅作品（分页 + liked/saved/任务状态；R-18 默认以 isR18 标记返回元数据，缩略图需显式 includeR18=1）。
   * R61.13：普通缓存仅 TTL 过期且 enabled、非 refresh → 立即返回旧缓存（stale:true），后台单飞 sync；
   * 显式 refresh/无缓存/siteMismatch/archiveSchemaStale 同步等待；后台 sync 失败只写订阅 lastError。
   * 兼容 pageSize / size 两种分页参数（pageSize 优先），默认 24，上限 50。
   */
  async works(id, { page = 1, pageSize, size, hideR18 = false, refresh = false, q = '' } = {}) {
    let sub = this._requireSub(id);
    if (this.api && typeof this.api.ensureScanned === 'function') {
      try { await this.api.ensureScanned(this.runtime); } catch { /* 列表仍可读缓存/同步 */ }
    }
    let cache = await this._readCache(id);
    const ttlMs = this._limitsFor(sub.source || 'pixiv').cacheTtlMs;
    const ageMs = cache?.fetchedAt ? Date.now() - Date.parse(cache.fetchedAt) : Number.POSITIVE_INFINITY;
    const adapterSite = this._adapter(sub.source || 'pixiv').site;
    // 站点迁移/切换（如旧缓存来自 kemono.cr，现默认 Pawchive）：缓存缺少 site 或不匹配 → 视为过期，首次 GET works 自动同步新源。
    const siteMismatch = typeof adapterSite === 'string' && cache !== null && cache.site !== adapterSite;
    // R58：旧版缓存缺少 archives[] 元数据（无 archiveSchema:2）→ 首次浏览自动重同步一次，随后 needsArchiveRepair/hasArchives 才准确
    const archiveSchemaStale = cache !== null && cache.archiveSchema !== 2;
    const ttlExpired = cache !== null && Number.isFinite(ageMs) && ageMs > ttlMs;
    const expired = !cache || !Number.isFinite(ageMs) || ttlExpired || siteMismatch || archiveSchemaStale;
    // R61.13：已有普通缓存且仅 TTL 过期、enabled、非显式 refresh → 立即返回旧缓存（stale-while-revalidate）；
    // 无缓存/siteMismatch/archiveSchemaStale/无有效 fetchedAt 仍同步等待以保兼容。
    const canServeStale = !refresh && sub.enabled === true && cache !== null && ttlExpired && !siteMismatch && !archiveSchemaStale;
    let syncError = null;
    let refreshed = false;

    if (refresh || (expired && sub.enabled && !canServeStale)) {
      try {
        await this.sync(id);
        cache = await this._readCache(id);
        refreshed = true;
      } catch (err) {
        if (refresh || !cache) throw err;
        syncError = { code: err?.code || 'upstream_error', message: String(err?.message || '同步失败').slice(0, 300) };
      }
    } else if (canServeStale) {
      // 后台单飞 sync：已有同步在飞时由 sync() 内部 _syncing 复用同一 promise；错误由 _doSync 写入订阅 lastError。
      // 这里只挂 catch 防后台拒绝成为未处理拒绝，不 await、不向本次 works 抛错。
      try {
        if (!this._syncing.has(id)) {
          const bg = this.sync(id);
          if (bg && typeof bg.catch === 'function') bg.catch(() => {});
        }
      } catch { /* 后台触发失败不影响旧缓存返回 */ }
    }
    sub = this._findSub(id) || sub;
    if (!cache) {
      if (!sub.enabled) throw new HttpError(409, 'subscription_disabled', '订阅已停用且尚无作品缓存；启用后可浏览');
      throw new HttpError(502, 'upstream_error', '暂无作品缓存，请稍后重试同步');
    }
    const all = Array.isArray(cache.works) ? cache.works : [];
    const visible = hideR18 ? all.filter((work) => !(work.xRestrict > 0 || work.r18 === true)) : all;
    const r18Count = all.filter((work) => work.xRestrict > 0 || work.r18 === true).length;
    // 当前订阅内搜索（纯缓存过滤；不调用上游搜索、不改变同步/保存状态/R-18 gate）：
    // q 为空/缺省/全空白 = 全部；trim；最多 100 字符（超出截断）；大小写不敏感；标题/作者/tags[]/sourceId 各字段 OR 的子串包含。
    // 使用普通字符串 includes（不使用 RegExp），中英文/空格/正则特殊字符均安全。
    const rawQuery = q === undefined || q === null ? '' : String(q);
    const query = rawQuery.trim().slice(0, 100);
    const needle = query.toLowerCase();
    const matchesQuery = (work) => {
      if (!needle) return true;
      const fields = [];
      if (typeof work?.title === 'string') fields.push(work.title);
      if (typeof work?.author === 'string') fields.push(work.author);
      if (typeof work?.sourceId === 'string' || typeof work?.sourceId === 'number') fields.push(String(work.sourceId));
      if (Array.isArray(work?.tags)) {
        for (const tag of work.tags) {
          if (typeof tag === 'string') fields.push(tag);
        }
      }
      return fields.some((value) => value.toLowerCase().includes(needle));
    };
    const filtered = query ? visible.filter(matchesQuery) : visible;
    const safePage = toInt(page, 1, 1, Number.MAX_SAFE_INTEGER);
    const safeSize = toInt(pageSize !== undefined ? pageSize : size, 24, 1, 50);
    const start = (safePage - 1) * safeSize;
    const slice = filtered.slice(start, start + safeSize);
    const items = slice.map((work) => this._publicWork(work));
    const cacheAge = cache.fetchedAt ? Date.now() - Date.parse(cache.fetchedAt) : Number.POSITIVE_INFINITY;
    return {
      schema: 1,
      subscriptionId: id,
      subscription: this._subView(sub),
      total: filtered.length,
      unfilteredTotal: visible.length,
      query,
      q: query,
      page: safePage,
      pageSize: safeSize,
      size: safeSize,
      items,
      hasMore: start + items.length < filtered.length,
      r18Count,
      r18Hidden: hideR18 ? r18Count : 0,
      fetchedAt: cache.fetchedAt || null,
      stale: !refreshed && (!Number.isFinite(cacheAge) || cacheAge > ttlMs),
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
    const { pages, upstreamThumbUrl, archives, ...rest } = work;
    const source = work.source || 'pixiv';
    const sourceId = String(work.sourceId);
    const workId = work.id || `${source}:${sourceId}`;
    const r18 = this._isR18(work);
    const indexed = this.runtime.state.wallpapers.get(workId);
    const inLibraryEntry = !!(indexed && indexed.type === 'Work' && indexed.source === source && String(indexed.sourceId) === sourceId);
    const saved = work.saved === true || inLibraryEntry;
    const inLibrary = saved && inLibraryEntry;
    const activeJob = this.activeByWork.get(workId);
    const lastJob = activeJob || this.lastJobByWork.get(workId) || null;
    const total = Number(work.pageCount) || (Array.isArray(pages) ? pages.length : 0);
    const repairing = !!(activeJob && activeJob._forceRepair === true && (activeJob.status === 'queued' || activeJob.status === 'running'));
    let saveState = saved ? 'saved' : 'not_saved';
    let progress = saved ? { done: total, total } : null;
    let error = null;
    if (repairing) {
      saveState = activeJob.status === 'queued' ? 'queued' : 'downloading';
      progress = JSON.parse(JSON.stringify(activeJob.progress || { done: 0, total }));
    } else if (!saved && lastJob) {
      if (lastJob.status === 'queued') saveState = 'queued';
      else if (lastJob.status === 'running') saveState = 'downloading';
      else if (lastJob.status === 'failed') saveState = 'failed';
      else if (lastJob.status === 'done') saveState = 'saved';
      progress = JSON.parse(JSON.stringify(lastJob.progress || { done: 0, total }));
      if (saveState === 'failed' && lastJob.error) error = { code: lastJob.error.code, message: lastJob.error.message };
    }
    const savedFlag = saved || saveState === 'saved';
    const limits = this._limitsFor(source);
    const archiveList = Array.isArray(archives) ? archives : [];
    const archivesIncluded = Array.isArray(work.archivesIncluded) ? work.archivesIncluded : [];
    const indexedWork = indexed && indexed.type === 'Work' ? indexed : null;
    const hasArchives = archiveList.length > 0 || archivesIncluded.length > 0 || work.hasArchives === true || indexedWork?.archiveIncluded === true;
    const archiveCount = Math.max(archiveList.length, Number(work.archiveCount) || 0, archivesIncluded.length);
    const archiveNames = (archivesIncluded.length > 0 ? archivesIncluded.map((x) => x?.name) : archiveList.map((a) => a?.name)).filter((x) => typeof x === 'string' && x).slice(0, 50);
    const archiveIncluded = savedFlag && (work.archiveIncluded === true || archivesIncluded.length > 0 || indexedWork?.archiveIncluded === true);
    const needsArchiveRepair = savedFlag && hasArchives && !archiveIncluded;
    const hasDirectPages = Array.isArray(pages) && pages.length > 0;
    // R58：仅 zip/cbz 图包无直出图的作品也可保存（pageCount=0 直到保存/修复后从缓存更新为实际提取页数）
    let supported = work.supported !== false && (total > 0 || hasArchives);
    let unsupportedReason = work.unsupportedReason || (supported ? null : 'unknown');
    // 超过当前来源的保存页数上限：列表即标为不支持，客户端灰显不请求图片/不 POST like
    if (supported && total > limits.maxPages) {
      supported = false;
      unsupportedReason = 'too_many_pages';
    }
    const proxyThumb = `/thumbs/${work.subscriptionId}/${sourceId}${r18 ? '?includeR18=1' : ''}`;
    // 不支持保存的帖子（纯视频/非图片附件/空帖/超页数）或无直出图的 archive-only：不提供 thumbUrl/previewUrl，客户端不请求封面
    const thumb = supported && hasDirectPages ? (work.thumbnail || proxyThumb) : null;
    const workAdapter = this.adapters.get(source);
    const serviceName = work.service && typeof workAdapter?.serviceDisplayName === 'function' ? workAdapter.serviceDisplayName(work.service) : work.service;
    return {
      ...rest,
      source,
      sourceName: workAdapter?.name || source,
      ...(work.service ? { serviceName } : {}),
      sourceId,
      title: work.title || `作品 ${sourceId}`,
      author: work.author || null,
      authorId: work.authorId || null,
      sourceUrl: work.sourceUrl || '',
      pageCount: total,
      supported,
      unsupportedReason,
      hasArchives,
      archiveCount,
      archiveNames,
      archiveIncluded,
      needsArchiveRepair,
      repairing,
      archivesIncluded: archivesIncluded.filter((x) => x && typeof x === 'object').map((x) => ({ name: String(x.name || ''), imageCount: Number(x.imageCount) || 0 })),
      unsupportedArchives: Array.isArray(work.unsupportedArchives) ? work.unsupportedArchives.filter((x) => typeof x === 'string') : [],
      duplicateDirectCount: Number(work.duplicateDirectCount) || 0,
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
      ...((this.runtime.pixivAccount && typeof this.runtime.pixivAccount.decorateWork === 'function') ? (this.runtime.pixivAccount.decorateWork(source, sourceId) || {}) : {}),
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
    const adapter = this._adapter(sub.source || 'pixiv');
    const { buffer } = await this._adapterDownload(adapter, upstream, { maxBytes: 1024 * 1024 });
    const ext = sniffImageExt(buffer);
    if (!ext) throw new HttpError(502, 'upstream_bad_response', '头像不是受支持的图片格式');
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
    const sub = this._requireSub(id);
    const source = sub.source || 'pixiv';
    const adapter = this._adapter(source);
    if (!this._isValidSourceId(source, String(sourceId))) throw notFound('work_not_found', '非法作品 id');
    const limits = this._limitsFor(source);
    let cache = await this._readCache(id);
    let work = cache?.works?.find((item) => String(item.sourceId) === String(sourceId));
    const adapterSite = typeof adapter.site === 'string' ? adapter.site : null;
    const siteMismatch = adapterSite !== null && cache !== null && cache.site !== adapterSite;
    if (!work || siteMismatch) {
      try {
        await this.sync(id);
        cache = await this._readCache(id);
        work = cache?.works?.find((item) => String(item.sourceId) === String(sourceId));
      } catch (err) {
        // 站点切换时同步失败：若无旧作品缓存才报错；否则继续尝试旧缓存（可能仍指向旧源 URL）
        if (!work) throw err;
      }
    }
    if (!work) throw notFound('work_not_found', `订阅缓存中没有作品 ${sourceId}`);
    if (this._isR18(work) && !includeR18) {
      throw new HttpError(403, 'r18_not_allowed', 'R-18 作品缩略图需显式允许（请求头 X-Include-R18: 1 或 ?includeR18=1）');
    }
    // 来源适配器可提供动态缩略图 URL（如 Kemono 从旧缓存的原图 URL 重算 img.kemono.cr 缩略图地址，升级后立即生效）；
    // 没有该能力或返回空时沿用缓存 work.upstreamThumbUrl（Pixiv/旧 mock 兼容）。
    let upstreamThumbUrl = work.upstreamThumbUrl || null;
    if (typeof adapter.thumbnailUrlForWork === 'function') {
      try { upstreamThumbUrl = adapter.thumbnailUrlForWork(work) || upstreamThumbUrl; } catch { /* 回退缓存值 */ }
    }
    if (!upstreamThumbUrl || (Array.isArray(work.pages) && work.pages.length > limits.maxPages)) throw notFound('thumbnail_unavailable', '该作品没有可用的缩略图地址');

    const cacheFile = path.join(this.thumbsDir, `${id}__${sourceId}.bin`);
    try {
      const stat = await fsp.stat(cacheFile);
      if (stat.isFile() && stat.size > 0 && stat.size <= limits.maxThumbBytes) {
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

    const { buffer } = await this._adapterDownload(adapter, upstreamThumbUrl, { maxBytes: limits.maxThumbBytes });
    const ext = sniffImageExt(buffer);
    if (!ext) throw new HttpError(502, 'upstream_bad_response', '缩略图不是受支持的图片格式');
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

  // ---------------------------------------------------------------- 预览页代理（/previews/:subId/:sourceId/:pageIndex）

  /**
   * 订阅作品原图页预览（不落盘到壁纸库、不触发 rescan/export）。
   * - 取当前 profile 的订阅作品缓存；缓存缺失或 site 不匹配（旧 Kemono → Pawchive 迁移）时自动重同步。
   * - R-18 作品必须显式 includeR18=true（403 r18_not_allowed，先于读缓存/上游请求）。
   * - 下载 page.originalUrl 原图页（不是缩略图）：经适配器 downloadBinary（Pawchive 应用 UA/1 req·s 限速/代理/重定向；Pixiv 同样）。
   * - 按 magic 嗅探真实类型并返回正确 Content-Type；缓存到 thumbsDir/preview__<subId>__<sourceId>__<idx>.<ext>。
   * - 页不存在/越界/不支持 → 404 preview_not_found；pageIndex 非整数 → 400 invalid_page；上游错误透传。
   */
  async getPreviewPage(id, rawSourceId, rawPageIndex, { includeR18 = false } = {}) {
    const sub = this._requireSub(id);
    const source = sub.source || 'pixiv';
    const adapter = this._adapter(source);
    const sourceId = String(rawSourceId ?? '');
    if (!this._isValidSourceId(source, sourceId)) throw notFound('work_not_found', '非法作品 id');
    const idx = Number(rawPageIndex);
    if (!Number.isInteger(idx) || idx < 0) throw badRequest('invalid_page', '预览页序号必须是非负整数');
    const limits = this._limitsFor(source);
    let cache = await this._readCache(id);
    let work = cache?.works?.find((item) => String(item.sourceId) === sourceId);
    const adapterSite = typeof adapter.site === 'string' ? adapter.site : null;
    const siteMismatch = adapterSite !== null && cache !== null && cache.site !== adapterSite;
    if (!work || siteMismatch) {
      try {
        await this.sync(id);
        cache = await this._readCache(id);
        work = cache?.works?.find((item) => String(item.sourceId) === sourceId);
      } catch (err) {
        if (!work) throw err;
      }
    }
    if (!work) throw notFound('work_not_found', `订阅缓存中没有作品 ${sourceId}`);
    // R-18 门槛先于页校验/读缓存/任何上游请求（与 /thumbs 一致）
    if (this._isR18(work) && !includeR18) {
      throw new HttpError(403, 'r18_not_allowed', 'R-18 作品预览需显式允许（请求头 X-Include-R18: 1 或 ?includeR18=1）');
    }
    // R58：已补齐图包的作品，/previews 的页来自已落盘到当前 profile 壁纸库的 Work 文件（p0..pN；含图包提取页/直出 extras），
    // 不只是缓存的直出原图 URL；R-18 门槛已在上方先校验。本地读取受 root 路径包含校验限制，不触上游。
    const archiveIncludedNow = work.archiveIncluded === true || (Array.isArray(work.archivesIncluded) && work.archivesIncluded.length > 0);
    if (archiveIncludedNow) {
      const indexedWork = this.runtime.state.wallpapers.get(work.id || `${source}:${sourceId}`);
      if (indexedWork && indexedWork.type === 'Work' && Array.isArray(indexedWork.pages)) {
        const localPages = indexedWork.pages.slice().sort((a, b) => (Number(a?.page ?? 0) - Number(b?.page ?? 0)));
        const localPage = idx < localPages.length ? localPages[idx] : null;
        const root = localPage ? this.runtime.store.config.roots.find((r) => r.id === indexedWork.rootId) : null;
        if (localPage?.relPath && root?.path) {
          try {
            const rootAbs = path.resolve(root.path);
            const fileAbs = path.resolve(rootAbs, localPage.relPath);
            if (fileAbs.startsWith(rootAbs + path.sep)) {
              const buffer = await fsp.readFile(fileAbs);
              const ext = sniffImageExt(buffer);
              if (ext) return { buffer, contentType: mimeFromExt(ext), ext, pageIndex: idx, cached: false, local: true };
            }
          } catch { /* 本地页不可读时回退到直出页缓存/上游路径 */ }
        }
      }
    }
    const rawPages = Array.isArray(work.pages) ? work.pages : [];
    if (work.supported === false || rawPages.length === 0 || rawPages.length > limits.maxPages) {
      throw notFound('preview_not_found', '该作品没有可预览的图片页');
    }
    const pages = rawPages.slice().sort((a, b) => (Number(a?.page ?? 0) - Number(b?.page ?? 0)));
    if (idx >= pages.length) throw notFound('preview_not_found', `预览页不存在（共 ${pages.length} 页）`);
    const page = pages[idx];
    if (!page || typeof page.originalUrl !== 'string' || !page.originalUrl) throw notFound('preview_not_found', '该页没有可预览的原图地址');

    // 磁盘缓存：preview__<subId>__<sourceId>__<idx>.<ext>；命中校验大小 + magic + 扩展名一致
    const cachePrefix = `preview__${id}__${sourceId}__${idx}.`;
    let entries = [];
    try { entries = await fsp.readdir(this.thumbsDir); } catch { entries = []; }
    const cachedName = entries.find((name) => name.startsWith(cachePrefix));
    if (cachedName) {
      const file = path.join(this.thumbsDir, cachedName);
      try {
        const stat = await fsp.stat(file);
        if (stat.isFile() && stat.size > 0 && stat.size <= limits.maxPageBytes) {
          const buffer = await fsp.readFile(file);
          const ext = sniffImageExt(buffer);
          if (ext && cachedName.endsWith(`.${ext}`)) return { buffer, contentType: mimeFromExt(ext), ext, pageIndex: idx, cached: true };
        }
        await fsp.rm(file, { force: true }).catch(() => {});
      } catch { /* 缓存读取失败不致命，继续重新抓取 */ }
    }

    // 原图页（originalUrl）经适配器出站层下载：Pawchive 应用 UA/代理/1 req·s 限速/重定向；Pixiv 同
    const { buffer } = await this._adapterDownload(adapter, page.originalUrl, { maxBytes: limits.maxPageBytes });
    if (!buffer || buffer.length === 0) throw new HttpError(502, 'upstream_bad_response', '预览页内容为空');
    const ext = sniffImageExt(buffer);
    if (!ext) throw new HttpError(502, 'upstream_bad_response', '预览页不是受支持的图片格式');
    await fsp.mkdir(this.thumbsDir, { recursive: true });
    const fileName = `preview__${id}__${sourceId}__${idx}.${ext}`;
    const tmp = path.join(this.thumbsDir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
    try {
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, path.join(this.thumbsDir, fileName));
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return { buffer, contentType: mimeFromExt(ext), ext, pageIndex: idx, cached: false };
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

  _workPaths(rootAbs, dirName) {
    if (typeof dirName !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(dirName)) throw badRequest('invalid_work_id', '非法作品 id');
    const worksDir = path.join(rootAbs, 'works');
    const targetDir = path.join(worksDir, dirName);
    const rel = path.relative(rootAbs, targetDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(400, 'invalid_work_id', '非法作品路径');
    return { worksDir, targetDir };
  }

  async _inspectExisting(sourceId, targetDir, workId, source) {
    const indexed = this.runtime.state.wallpapers.get(workId);
    if (indexed && indexed.type === 'Work' && indexed.source === source && String(indexed.sourceId) === String(sourceId)) {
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
      if (raw && typeof raw === 'object' && raw.id === workId && raw.source === source && String(raw.sourceId) === String(sourceId)) {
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
  async _readSavedWorkJson(targetDir) {
    try { return JSON.parse(await fsp.readFile(path.join(targetDir, 'work.json'), 'utf8')); } catch { return null; }
  }

  /** R58：已有 work.json 是否已经完整包含当前帖子所有 zip/cbz 图包（归档标记 + 覆盖所有 archives + 页数/文件唯一且不少于图包内图片数） */
  _isSavedArchiveComplete(rawWork, freshArchives) {
    if (!rawWork || typeof rawWork !== 'object') return false;
    const included = Array.isArray(rawWork.archivesIncluded) ? rawWork.archivesIncluded.filter((x) => x && typeof x === 'object') : [];
    if (rawWork.archiveIncluded !== true && included.length === 0) return false;
    const includedNames = included.map((x) => x.name).filter((x) => typeof x === 'string' && x);
    if (!freshArchives.every((a) => includedNames.includes(a.name))) return false;
    const pages = Array.isArray(rawWork.pages) ? rawWork.pages : [];
    const pageCount = Number(rawWork.pageCount);
    if (!Number.isFinite(pageCount) || pageCount <= 0 || pages.length !== pageCount) return false;
    const files = pages.map((p) => p && p.file).filter((x) => typeof x === 'string' && x);
    if (files.length !== pages.length || new Set(files).size !== files.length) return false;
    const sumArchiveImages = included.reduce((sum, x) => sum + (Number(x.imageCount) || 0), 0);
    if (sumArchiveImages > pages.length) return false;
    return true;
  }

  /**
   * 喜欢该作品：幂等检查 → （必要时）入队异步下载。返回 `{saved, alreadySaved, job, ...}`。
   * R58：支持 force=true 对已保存但未包含 zip/cbz 图包（或旧版 9 页重复）的作品执行补齐/修复；
   * 已有完整图包或无图包 → alreadySaved 幂等无操作；修复仍走异步 202 job。
   */
  async like(id, rawSourceId, { allowR18 = false, force = false } = {}) {
    const sub = this._requireSub(id);
    const source = sub.source || 'pixiv';
    const adapter = this._adapter(source);
    const sourceId = String(rawSourceId ?? '');
    if (!this._isValidSourceId(source, sourceId)) throw badRequest('invalid_work_id', `非法作品 id（来源 ${source}）`);
    const workId = adapter.workIdFor(this._targetInfo(sub), sourceId);
    const dirName = adapter.workDirFor(this._targetInfo(sub), sourceId);

    const { rootAbs } = this._resolveLibraryRoot();
    await this._checkRootWritable(rootAbs);
    const { targetDir } = this._workPaths(rootAbs, dirName);

    // 同一作品已有任务（新保存或图包补齐）在排队/下载/修复中：先返回 alreadySaving（修复期间旧目录仍存在，不能误报 alreadySaved）
    const active = this.activeByWork.get(workId);
    if (active) {
      return {
        saved: false, alreadySaved: false, alreadySaving: true,
        repair: active._forceRepair === true,
        saveState: active.status === 'queued' ? 'queued' : 'downloading',
        progress: JSON.parse(JSON.stringify(active.progress)),
        workId, subscriptionId: id, inLibrary: false, jobId: active.id, job: this._publicJob(active),
      };
    }

    const existing = await this._inspectExisting(sourceId, targetDir, workId, source);
    const finishExisting = async (extra = {}) => {
      if (!this.runtime.state.wallpapers.has(workId)) {
        try { await this.api.rescan(this.runtime); } catch (err) { this.warn(`[subscriptions] alreadySaved 重扫失败：${err.message}`); }
      }
      await this._markSaved(id, sourceId, { ...(extra.archivePatch ? { archive: extra.archivePatch } : {}) });
      const indexedWork = this.runtime.state.wallpapers.get(workId);
      const total = Number(indexedWork?.pageCount) || Number(extra.total) || null;
      return {
        saved: true, alreadySaved: true, alreadySaving: false, repair: false, saveState: 'saved',
        workId, subscriptionId: id, inLibrary: true,
        progress: total ? { done: total, total } : null,
        needsArchiveRepair: extra.needsArchiveRepair === true,
        archiveIncluded: extra.archiveIncluded === true,
        jobId: null, job: null, workDir: `works/${dirName}`,
      };
    };
    if (existing.exists) {
      if (!existing.valid) {
        throw new HttpError(409, 'work_dir_conflict', `目标目录 works/${dirName} 已存在但不是同一作品（${existing.reason || '内容不符'}），为保护已有文件未覆盖；请先备份/移走该目录再试`);
      }
      if (!force) return finishExisting({ total: Number(this.runtime.state.wallpapers.get(workId)?.pageCount) || null });
      // force：读最新帖子详情（拿 archives）；无图包 → alreadySaved 幂等
      const freshForce = await this._adapterGetWorkDetail(adapter, this._targetInfo(sub), sourceId, { author: sub.displayName });
      const freshArchives = Array.isArray(freshForce.archives) ? freshForce.archives : [];
      if (freshArchives.length === 0) return finishExisting({ total: Number(this.runtime.state.wallpapers.get(workId)?.pageCount) || Number(freshForce.pageCount) || null, archiveIncluded: true });
      const currentWorkJson = await this._readSavedWorkJson(targetDir);
      if (this._isSavedArchiveComplete(currentWorkJson, freshArchives)) {
        const patch = { pageCount: Number(currentWorkJson.pageCount), archivesIncluded: currentWorkJson.archivesIncluded, archiveCount: freshArchives.length };
        return finishExisting({ total: Number(currentWorkJson.pageCount), archiveIncluded: true, needsArchiveRepair: false, archivePatch: patch });
      }
      // 不完整（旧 9 页无 archive 标记 / 页数不足 / 重复 / 新图包未包含）→ 入队异步补齐（旧目录保留到新目录完整后原子替换）
      const item = { ...freshForce, subscriptionId: id };
      if (this.pendingCount >= this.maxQueue) throw new HttpError(429, 'save_queue_full', `保存队列已满（上限 ${this.maxQueue}），请稍后再试`);
      const job = this._enqueueJob({ subscriptionId: id, item, allowR18, forceRepair: true });
      return {
        saved: false, alreadySaved: false, alreadySaving: false, repair: true, needsArchiveRepair: true,
        saveState: 'queued', progress: JSON.parse(JSON.stringify(job.progress)),
        workId, subscriptionId: id, inLibrary: false, jobId: job.id, job: this._publicJob(job),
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
    if (!item) throw notFound('work_not_found', `订阅 ${id} 的作品缓存中没有 ${sourceId}（可能已删除或不在该创作者公开作品中）`);
    if (String(item.authorId || '') !== String(sub.userId || sub.target)) {
      throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅创作者 ${sub.target}`);
    }
    if (item.service && sub.service && String(item.service) !== String(sub.service)) {
      throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅来源 ${sub.service}`);
    }
    const limits = this._limitsFor(source);
    // R-18：列表仅返回带 isR18 标记的元数据，缩略图需显式 includeR18=1；喜欢=用户明确点击的本接口调用，
    // 不自动保存任何作品。allowR18 参数/请求头保留兼容，但不再作为额外门槛（受限内容若上游要求登录则返回 auth_required）。
    if (item.illustType === 2 || item.workType === 'ugoira') {
      throw new HttpError(400, 'unsupported_work', '暂不支持保存 Pixiv 动图（ugoira）作品');
    }
    const itemArchives = Array.isArray(item.archives) ? item.archives : [];
    if (Array.isArray(item.pages) && item.pages.length > limits.maxPages) {
      throw new HttpError(400, 'too_many_pages', `作品页数 ${item.pages.length} 超过上限 ${limits.maxPages}`);
    }
    if (!item.supported || ((!Array.isArray(item.pages) || item.pages.length === 0) && itemArchives.length === 0)) {
      throw new HttpError(400, 'unsupported_work', `该作品暂不可保存（${item.unsupportedReason || '页面不可用'}）`);
    }
    if (this.pendingCount >= this.maxQueue) {
      throw new HttpError(429, 'save_queue_full', `保存队列已满（上限 ${this.maxQueue}），请稍后再试`);
    }
    const job = this._enqueueJob({ subscriptionId: id, item, allowR18 });
    return {
      saved: false, alreadySaved: false, alreadySaving: false,
      saveState: 'queued', progress: JSON.parse(JSON.stringify(job.progress)),
      workId, subscriptionId: id, inLibrary: false, jobId: job.id, job: this._publicJob(job),
    };
  }

  _enqueueJob({ subscriptionId, item, allowR18, forceRepair = false }) {
    const now = new Date().toISOString();
    const id = `job_${crypto.randomBytes(6).toString('hex')}`;
    const controller = new AbortController();
    const title = cleanText(item.title) || cleanText(item.name) || '';
    const author = cleanText(item.author) || '';
    const job = {
      id,
      subscriptionId,
      source: item.source || 'pixiv',
      sourceId: String(item.sourceId),
      workId: item.id || `${item.source || 'pixiv'}:${item.sourceId}`,
      title,
      author,
      hasArchives: item.hasArchives === true || (Array.isArray(item.archives) && item.archives.length > 0),
      status: 'queued',
      progress: { done: 0, total: Array.isArray(item.pages) ? item.pages.length : Number(item.pageCount) || 0, phase: 'pages', doneBytes: 0, totalBytes: 0, archiveIndex: 0, archiveCount: Array.isArray(item.archives) ? item.archives.length : 0 },
      receivedBytes: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      error: null,
      result: null,
      _item: item,
      _allowR18: allowR18 === true,
      _forceRepair: forceRepair === true,
      _tmpDir: null,
      _renamed: false,
      _backupDir: null,
      _cancelRequested: false,
      _canceling: false,
      _committing: false,
      _controller: controller,
      _controllerUsed: false,
    };
    this.jobs.set(id, job);
    this.activeByWork.set(job.workId, job);
    this.lastJobByWork.set(job.workId, job);
    this.queue.push(job);
    this._schedulePersistJobs({ immediate: true });
    this._scheduleNext();
    return job;
  }

  /** R59：显式等待队列调度（每 profile 同时 1 个 activeJob；结束后启动下一个 queued） */
  _scheduleNext() {
    if (this.activeJob) return;
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) continue;
      if (next.status !== 'queued' || next._cancelRequested) continue;
      this.activeJob = next;
      this._runJob(next).catch((err) => {
        this.warn(`[subscriptions] 保存任务异常：${err?.message || err}`);
      }).finally(() => {
        if (this.activeJob === next) this.activeJob = null;
        this._scheduleNext();
      });
      return;
    }
  }

  /** 当前队列位置：queued 为 1-based；running/终态为 0（或 null 由 UI 自行处理） */
  _queuePosition(job) {
    if (!job || job.status !== 'queued') return 0;
    const idx = this.queue.indexOf(job);
    return idx >= 0 ? idx + 1 : 0;
  }

  _publicJob(job) {
    return {
      id: job.id,
      subscriptionId: job.subscriptionId,
      source: job.source || 'pixiv',
      sourceId: job.sourceId,
      workId: job.workId,
      title: job.title || '',
      author: job.author || '',
      hasArchives: job.hasArchives === true,
      status: job.status,
      repair: job._forceRepair === true,
      queuePosition: this._queuePosition(job),
      cancelable: (job.status === 'queued' || job.status === 'running') && job._committing !== true,
      canceling: job.status === 'running' && job._cancelRequested === true,
      progress: JSON.parse(JSON.stringify(job.progress || { done: 0, total: 0 })),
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
    if (!job) {
      // R60 P2：无持久记录/旧版本任务真丢失时保留兼容 message/code，附加 details.lost:true 供客户端识别
      const err = notFound('job_not_found', '没有该保存任务（任务记录仅保留在本次服务进程内）');
      err.details = { ...(err.details && typeof err.details === 'object' ? err.details : {}), lost: true };
      throw err;
    }
    return this._publicJob(job);
  }

  /** R59：队列快照（当前 profile）——运行+排队按执行顺序；recent 最近失败/取消最多 10 条 */
  getQueue() {
    const items = [];
    if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'queued')) items.push(this._publicJob(this.activeJob));
    for (const job of this.queue) items.push(this._publicJob(job));
    const recent = Array.from(this.jobs.values())
      .filter((job) => job.status === 'failed' || job.status === 'canceled')
      .sort((a, b) => String(b.finishedAt || '').localeCompare(String(a.finishedAt || '')))
      .slice(0, 10)
      .map((job) => this._publicJob(job));
    return {
      items,
      activeJobId: this.activeJob ? this.activeJob.id : null,
      runningCount: this.activeJob && this.activeJob.status === 'running' ? 1 : 0,
      queuedCount: this.queue.length,
      pendingCount: this.pendingCount,
      maxQueue: this.maxQueue,
      recent,
    };
  }

  /** R59：取消单个任务（queued 立即；running 请求取消并 abort，最终 getJob 为 canceled；canceled 幂等；done/failed 409） */
  cancelJob(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw notFound('job_not_found', '没有该保存任务');
    const job = this.jobs.get(jobId);
    if (!job) throw notFound('job_not_found', '没有该保存任务（任务记录仅保留在本次服务进程内）');
    if (job.status === 'canceled') return { job: this._publicJob(job), alreadyCanceled: true };
    if (job.status === 'done' || job.status === 'failed') {
      throw new HttpError(409, 'job_not_cancelable', `任务已${job.status === 'done' ? '完成' : '失败'}，无法取消`);
    }
    if (job._committing === true) {
      throw new HttpError(409, 'job_not_cancelable', '任务正在提交落盘，无法取消');
    }
    if (job.status === 'queued') {
      const idx = this.queue.indexOf(job);
      if (idx >= 0) this.queue.splice(idx, 1);
      job._cancelRequested = true;
      job._canceling = true;
      job.status = 'canceled';
      job.finishedAt = new Date().toISOString();
      job.error = null;
      job.result = null;
      this._bump(job);
      if (this.activeByWork.get(job.workId) === job) this.activeByWork.delete(job.workId);
      if (this.lastJobByWork.get(job.workId) === job) this.lastJobByWork.delete(job.workId);
      job._canceling = false;
      this._trimJobs();
      this._schedulePersistJobs({ immediate: true });
      return { job: this._publicJob(job) };
    }
    // running：标记取消并 abort 当前下载；_runJob 会在边界/异常处理中清理临时目录并置 canceled
    job._cancelRequested = true;
    job._canceling = true;
    this._bump(job);
    try { job._controller?.abort(); } catch { /* ignore */ }
    this._schedulePersistJobs({ immediate: true });
    return { job: this._publicJob(job), canceling: true };
  }

  /** R59：queued 重排；move='top'|'up'（兼容 {top:true}）；只影响等待队列 */
  prioritizeJob(jobId, { move = null, top = false } = {}) {
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw notFound('job_not_found', '没有该保存任务');
    const job = this.jobs.get(jobId);
    if (!job) throw notFound('job_not_found', '没有该保存任务（任务记录仅保留在本次服务进程内）');
    if (job.status !== 'queued') {
      throw new HttpError(409, 'job_not_queued', job.status === 'running' ? '任务正在运行，不能调整排队顺序' : '任务已结束，不能调整排队顺序');
    }
    const idx = this.queue.indexOf(job);
    if (idx < 0) throw new HttpError(409, 'job_not_queued', '任务不在等待队列中');
    const action = top === true ? 'top' : (move || 'top');
    if (!['top', 'up'].includes(action)) throw badRequest('invalid_move', 'move 仅支持 top 或 up');
    if (action === 'top') {
      if (idx > 0) { this.queue.splice(idx, 1); this.queue.unshift(job); }
    } else if (idx > 0) {
      this.queue.splice(idx, 1);
      this.queue.splice(idx - 1, 0, job);
    }
    this._schedulePersistJobs({ immediate: true });
    return { jobId: job.id, queuePosition: this._queuePosition(job), job: this._publicJob(job) };
  }

  /** R59：取消全部等待任务；includeRunning=true 时也取消运行中任务（不含正在提交的） */
  cancelAllQueued({ includeRunning = false } = {}) {
    let canceled = 0;
    const queued = this.queue.slice();
    for (const job of queued) {
      try { const r = this.cancelJob(job.id); if (r.job?.status === 'canceled') canceled += 1; } catch { /* ignore */ }
    }
    if (includeRunning && this.activeJob && this.activeJob.status === 'running' && this.activeJob._committing !== true) {
      try { const r = this.cancelJob(this.activeJob.id); if (r.job && (r.job.status === 'canceled' || r.job.canceling === true)) canceled += 1; } catch { /* ignore */ }
    }
    return { canceled, ...this.getQueue() };
  }

  _trimJobs() {
    // 只保留最近 100 个已完成/失败/取消任务，防止长期运行内存无限；队列中/运行中不裁剪
    if (this.jobs.size <= 100) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= 100) break;
      if (job.status === 'done' || job.status === 'failed' || job.status === 'canceled') {
        this.jobs.delete(id);
        if (this.lastJobByWork.get(job.workId) === job && job.status === 'canceled') this.lastJobByWork.delete(job.workId);
      }
    }
  }

  _throwIfCanceled(job) {
    if (job && job._cancelRequested === true) throw new HttpError(499, 'job_canceled', '任务已取消');
  }

  async _downloadPage(page, job, adapter, maxPageBytes) {
    this._throwIfCanceled(job);
    const candidates = [];
    if (page.originalUrl) candidates.push({ url: page.originalUrl, quality: 'original' });
    if (page.regularUrl && page.regularUrl !== page.originalUrl) candidates.push({ url: page.regularUrl, quality: 'regular' });
    if (candidates.length === 0) throw new HttpError(400, 'pages_unavailable', '作品页面没有可下载的 URL');
    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      try {
        const { buffer, contentType } = await this._adapterDownload(adapter, candidate.url, { maxBytes: maxPageBytes, signal: job?._controller?.signal });
        this._throwIfCanceled(job);
        if (!buffer || buffer.length === 0) throw new HttpError(400, 'invalid_image', '下载的页面内容为空');
        const ext = sniffImageExt(buffer);
        if (!ext) {
          throw new HttpError(400, 'invalid_image', `下载内容不是受支持的图片格式（Content-Type: ${contentType || '未知'}）`);
        }
        return { buffer, ext, quality: candidate.quality };
      } catch (err) {
        this._throwIfCanceled(job);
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
    if (rawCode === 'ENOSPC' || rawCode === 'disk_full' || /no space left|disk full|ENOSPC/i.test(message)) {
      return { code: 'disk_full', message: '磁盘空间不足，保存失败' };
    }
    const passthrough = ['unsupported_work', 'too_many_pages', 'no_library_root', 'library_root_missing', 'library_root_not_writable', 'work_dir_conflict', 'work_not_found', 'creator_not_found', 'rate_limited', 'auth_required', 'cloudflare_blocked', 'upstream_timeout', 'upstream_unreachable', 'upstream_bad_response', 'upstream_error', 'source_unavailable', 'not_found', 'archive_too_large', 'archive_invalid', 'archive_unsupported', 'archive_download_failed'];
    if (passthrough.includes(rawCode)) return { code: rawCode, message, ...(err?.causeCode ? { causeCode: err.causeCode } : {}) };
    return { code: 'download_failed', message, causeCode: rawCode };
  }

  _bump(job) {
    job.updatedAt = new Date().toISOString();
  }

  /**
   * 落盘后确保当前 profile 的壁纸索引已含该 Work（/api/wallpapers 与 /api/export 立即可见）：
   * 重扫最多 2 次（重试 120ms）；仍失败/索引缺该 workId → 抛 index_refresh_failed（job failed，可重试；文件已保留，下次 like 走 alreadySaved 幂等并再次重扫）。
   * 这样 job status=done 的语义严格保证：done 返回前 export/wallpapers 已包含新 Work。
   */
  async _rescanForSavedWork(job, expectedPageCount = null) {
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.api.rescan(this.runtime);
        const indexed = this.runtime.state.wallpapers.get(job.workId);
        if (indexed && (expectedPageCount === null || Number(indexed.pageCount) === Number(expectedPageCount))) return null;
        lastErr = new Error(indexed ? `重扫后索引页数 ${indexed.pageCount} 与预期 ${expectedPageCount} 不符` : `重扫后索引仍缺少 ${job.workId}`);
      } catch (err) {
        lastErr = err;
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 120));
    }
    const detail = String(lastErr?.message || '重扫失败').slice(0, 200);
    this.warn(`[subscriptions] 作品已落盘但壁纸索引刷新失败：${detail}`);
    throw new HttpError(502, 'index_refresh_failed', `作品文件已落盘，但壁纸库索引刷新失败，请稍后重试保存（${detail}）`);
  }

  /** R59：有界并行下载页面；按 index 归位由 worker 负责；任一失败/取消立即 abort 其余未完成下载并抛出首个错误 */
  async _downloadPagesPool(job, pagesList, worker, concurrency) {
    const total = pagesList.length;
    if (total === 0) return;
    const limit = Math.max(1, Math.min(Number(concurrency) || 1, total, 8));
    let nextIndex = 0;
    let firstErr = null;
    const runWorker = async () => {
      while (true) {
        if (firstErr) return;
        this._throwIfCanceled(job);
        const index = nextIndex;
        nextIndex += 1;
        if (index >= total) return;
        try {
          await worker(index, pagesList[index]);
        } catch (err) {
          if (firstErr === null) {
            firstErr = err;
            try { job._controller?.abort(); } catch { /* ignore */ }
          }
          return;
        }
      }
    };
    await Promise.allSettled(Array.from({ length: limit }, () => runWorker()));
    if (firstErr) throw firstErr;
    this._throwIfCanceled(job);
  }

  async _runJob(job) {
    const startedAt = new Date().toISOString();
    job.status = 'running';
    job.startedAt = startedAt;
    const repair = job._forceRepair === true;
    job.progress = { ...(job.progress || {}), phase: 'pages', done: 0, doneBytes: 0, totalBytes: 0, archiveIndex: 0, archiveCount: Number(job.progress?.archiveCount) || 0 };
    this._bump(job);
    this._schedulePersistJobs({ immediate: true });
    try {
      this._assertAlive();
      this._throwIfCanceled(job);
      const sub = this._findSub(job.subscriptionId);
      if (!sub) throw notFound('not_found', '订阅已被删除，任务取消');
      const source = sub.source || 'pixiv';
      const adapter = this._adapter(source);
      const targetInfo = this._targetInfo(sub);
      const limits = this._limitsFor(source);
      const sourceId = job.sourceId;
      const workId = adapter.workIdFor(targetInfo, sourceId);
      const dirName = adapter.workDirFor(targetInfo, sourceId);

      // 下载前重新取一次详情，避免缓存中的原图 URL 过期（同时确保 R-18/类型策略以最新上游为准）
      this._throwIfCanceled(job);
      const fresh = await this._adapterGetWorkDetail(adapter, targetInfo, sourceId, { author: sub.displayName, signal: job._controller?.signal }).catch((err) => { if (job._cancelRequested) throw new HttpError(499, 'job_canceled', '任务已取消'); throw err; });
      this._throwIfCanceled(job);
      if (sub.virtualBookmarks !== true && String(fresh.authorId || '') !== String(sub.userId || sub.target)) {
        throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅创作者 ${sub.target}`);
      }
      if (sub.virtualBookmarks !== true && fresh.service && sub.service && String(fresh.service) !== String(sub.service)) {
        throw notFound('work_not_found', `作品 ${sourceId} 不属于订阅来源 ${sub.service}`);
      }
      if (fresh.illustType === 2 || fresh.workType === 'ugoira') {
        throw new HttpError(400, 'unsupported_work', '暂不支持保存 Pixiv 动图（ugoira）作品');
      }
      const orderedDirect = (Array.isArray(fresh.pages) ? fresh.pages : []).slice().sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
      const freshArchives = (Array.isArray(fresh.archives) ? fresh.archives : []).filter((a) => a && typeof a.originalUrl === 'string' && a.originalUrl);
      if (!fresh.supported || (orderedDirect.length === 0 && freshArchives.length === 0)) {
        throw new HttpError(400, 'unsupported_work', `该作品暂不可保存（${fresh.unsupportedReason || '页面不可用'}）`);
      }
      if (orderedDirect.length > limits.maxPages) {
        throw new HttpError(400, 'too_many_pages', `作品页数 ${orderedDirect.length} 超过上限 ${limits.maxPages}`);
      }
      const hasArchiveWork = freshArchives.length > 0;

      const { rootAbs } = this._resolveLibraryRoot();
      await this._checkRootWritable(rootAbs);
      const { worksDir, targetDir } = this._workPaths(rootAbs, dirName);
      try {
        await fsp.mkdir(worksDir, { recursive: true });
      } catch (err) {
        throw new HttpError(409, 'library_root_not_writable', `无法创建 works 目录（${err.code || err.message}）`);
      }

      // 已有同名目录/已落盘：普通新保存路径不覆盖；R58 force 修复路径允许继续（旧目录保留至新目录完整后原子替换）
      const existingBefore = await this._inspectExisting(sourceId, targetDir, workId, source);
      if (existingBefore.exists) {
        if (!existingBefore.valid) {
          throw new HttpError(409, 'work_dir_conflict', `目标目录 works/${dirName} 已存在但不是同一作品（${existingBefore.reason || '内容不符'}），为保护已有文件未覆盖`);
        }
        if (!repair) {
          job.result = {
            saved: true,
            alreadySaved: true,
            repaired: false,
            workId: job.workId,
            subscriptionId: job.subscriptionId,
            workDir: `works/${dirName}`,
            pageCount: orderedDirect.length,
            quality: {},
            warning: null,
          };
          const indexedBefore = this.runtime.state.wallpapers.get(workId);
          await this._rescanForSavedWork(job);
          await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id });
          job.status = 'done';
          return;
        }
      }

      // 清理该作品上次异常退出留下的隐藏临时目录/备份目录（仅限本模块命名格式）
      try {
        const entries = await fsp.readdir(worksDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && (entry.name.startsWith(`.tmp-${dirName}-`) || entry.name.startsWith(`.tmp-dl-${dirName}-`) || entry.name.startsWith(`.bak-${dirName}-`))) {
            await fsp.rm(path.join(worksDir, entry.name), { recursive: true, force: true }).catch(() => {});
          }
        }
      } catch { /* 清理旧临时目录失败不影响当前任务 */ }

      const tmpDir = path.join(worksDir, `.tmp-${dirName}-${job.id}`);
      job._tmpDir = tmpDir;
      await fsp.mkdir(tmpDir, { recursive: true });

      const pagesOut = [];
      const qualities = {};
      let totalBytes = 0;
      let archivesIncluded = [];
      let archiveIncluded = false;
      let finalPagesCount = 0;
      // R60.1：含有效 archives 时，失效的直出预览页（HTTP 404 upstream_not_found）跳过并计数；由 zip 提供完整内容
      let skippedDirectCount = 0;
      const rawDir = path.join(tmpDir, '.raw-direct');
      if (hasArchiveWork) await fsp.mkdir(rawDir, { recursive: true });

      if (!hasArchiveWork) {
        // 普通直出图片作品：保持既有流程（原图优先/必要时 regular 回退 → p0..pN）；R59 有界 worker 并行下载（适配器 limiter 仍限制请求开始间隔/并发）
        job.progress.phase = 'pages';
        job.progress.total = orderedDirect.length;
        job.progress.done = 0;
        job.progress.archiveCount = 0;
        this._bump(job);
        const pageResults = new Array(orderedDirect.length);
        const completed = { count: 0 };
        const pageWorkers = Math.max(1, Math.min(Number(adapter.rateLimit?.maxConcurrency) || 1, 8));
        await this._downloadPagesPool(job, orderedDirect, async (index, page) => {
          this._assertAlive();
          const dl = await this._downloadPage({ ...page, page: index }, job, adapter, limits.maxPageBytes);
          this._throwIfCanceled(job);
          const file = `p${index}.${dl.ext}`;
          await fsp.writeFile(path.join(tmpDir, file), dl.buffer);
          pageResults[index] = {
            page: index,
            file,
            originalName: cleanText(page.originalName) || originalNameFromUrl(page.originalUrl || page.regularUrl, file),
            quality: dl.quality,
          };
          qualities[dl.quality] = (qualities[dl.quality] || 0) + 1;
          totalBytes += dl.buffer.length;
          completed.count += 1;
          job.progress.done = completed.count;
          job.receivedBytes = totalBytes;
          this._bump(job);
          this._schedulePersistJobs();
        }, pageWorkers);
        for (const result of pageResults) pagesOut.push(result);
        finalPagesCount = pagesOut.length;
        job.progress.phase = 'finalizing';
        this._bump(job);
      } else {
        // R58：含 zip/cbz 图包的作品
        // 1) pages 阶段：先下载直出图到临时 raw 区并计算 sha256（不直接作为最终页；稍后与图包内容去重）
        job.progress.phase = 'pages';
        job.progress.total = orderedDirect.length;
        job.progress.done = 0;
        job.progress.archiveCount = freshArchives.length;
        this._bump(job);
        const directResults = new Array(orderedDirect.length);
        let receivedSoFar = 0;
        const directCompleted = { count: 0 };
        const directWorkers = Math.max(1, Math.min(Number(adapter.rateLimit?.maxConcurrency) || 1, 8));
        await this._downloadPagesPool(job, orderedDirect, async (index, page) => {
          this._assertAlive();
          let dl;
          try {
            dl = await this._downloadPage({ ...page, page: index }, job, adapter, limits.maxPageBytes);
          } catch (err) {
            // R60.1：Pawchive 旧帖直出 jpg 可能已失效（404）；作品有有效 zip/cbz 时跳过该预览页，不 abort 其它直出、不失败。
            // 非 404（超时/403/网络）仍失败可重试；解压失败/空仍失败（不静默丢）。无 archive 的普通作品不走此分支。
            if (err instanceof HttpError && err.code === 'upstream_not_found' && freshArchives.length > 0 && !job._cancelRequested) {
              skippedDirectCount += 1;
              directCompleted.count += 1;
              job.progress.done = directCompleted.count;
              job.updatedAt = new Date().toISOString();
              this.warn(`[subscriptions] 作品 ${workId} 直出预览页已失效（404），已跳过并按图包恢复完整内容（已跳过 ${skippedDirectCount} 页）`);
              this._schedulePersistJobs();
              return;
            }
            throw err;
          }
          this._throwIfCanceled(job);
          const rawFile = path.join(rawDir, `direct-${index}.${dl.ext}`);
          await fsp.writeFile(rawFile, dl.buffer);
          const sha256 = crypto.createHash('sha256').update(dl.buffer).digest('hex');
          directResults[index] = {
            rawFile,
            sha256,
            ext: dl.ext,
            size: dl.buffer.length,
            quality: dl.quality,
            originalName: cleanText(page.originalName) || originalNameFromUrl(page.originalUrl || page.regularUrl, `direct-${index}.${dl.ext}`),
          };
          receivedSoFar += dl.buffer.length;
          job.receivedBytes = receivedSoFar;
          directCompleted.count += 1;
          job.progress.done = directCompleted.count;
          this._bump(job);
          this._schedulePersistJobs();
        }, directWorkers);
        const directDownloaded = [];
        for (const result of directResults) if (result) directDownloaded.push(result);
        this._throwIfCanceled(job);

        // 2) 逐个流式下载/解压 zip/cbz 图包（R61.9：.part 落盘 + Range 续传 + 流式解压，不整包/整图入 Buffer）
        const archiveImages = [];
        const seenArchiveHashes = new Set();
        const seenArchiveNames = new Set();
        const stagingDir = path.join(worksDir, `.tmp-dl-${dirName}-${job.id}`);
        job._stagingDir = stagingDir;
        await fsp.mkdir(stagingDir, { recursive: true });
        await this._ensureDiskSpace(worksDir, 0, limits.archiveDiskReserveBytes, '下载前预检');
        for (let ai = 0; ai < freshArchives.length; ai += 1) {
          let archive = freshArchives[ai];
          const archiveName = cleanText(archive.name) || `archive-${ai + 1}.zip`;
          this._assertAlive();
          this._throwIfCanceled(job);
          const partFile = path.join(stagingDir, `archive-${ai}.zip.part`);
          const zipFile = path.join(stagingDir, `archive-${ai}.zip`);
          const extractDir = path.join(stagingDir, `ext-${ai}`);
          job.progress.phase = 'archive_download';
          job.progress.archiveIndex = ai + 1;
          job.progress.archiveCount = freshArchives.length;
          job.progress.done = 0;
          job.progress.doneBytes = 0;
          job.progress.totalBytes = 0;
          this._bump(job);
          this._schedulePersistJobs({ immediate: true });
          // R61.8：deferred 图包临时链接（temp_url/temp_expires）可能过期或返回 401/403/410；仅此时重取 fetchPost 详情按同名刷新链接，最多一次。
          const fetchRefreshedDeferred = async () => {
            try {
              const updated = await this._adapterGetWorkDetail(adapter, targetInfo, sourceId, { author: sub.displayName, signal: job._controller?.signal });
              const list = Array.isArray(updated?.archives) ? updated.archives : [];
              const found = list.find((a) => a && a.deferred === true && cleanText(a.name) === archiveName)
                || list.find((a) => a && cleanText(a.name) === archiveName && typeof a.originalUrl === 'string' && a.originalUrl);
              if (!found || typeof found.originalUrl !== 'string' || !found.originalUrl) throw new HttpError(502, 'archive_download_failed', `图包 ${archiveName} 的临时下载链接已失效，刷新后仍不可用`);
              return found;
            } catch (err) {
              if (job._cancelRequested) throw new HttpError(499, 'job_canceled', '任务已取消');
              if (err instanceof HttpError && err.code === 'archive_download_failed') throw err;
              const wrappedRefresh = new HttpError(502, 'archive_download_failed', `图包 ${archiveName} 的临时下载链接刷新失败`);
              wrappedRefresh.causeCode = err?.code || '';
              throw wrappedRefresh;
            }
          };
          const downloadArchive = async (a) => {
            const onProgress = (p) => {
              if (runtimeAlive(this, job) === false) return;
              job.progress.doneBytes = Number(p.receivedBytes) || 0;
              if (Number(p.totalBytes) > 0) job.progress.totalBytes = Number(p.totalBytes);
              job.receivedBytes = receivedSoFar + job.progress.doneBytes;
              job.updatedAt = new Date().toISOString();
              this._schedulePersistJobs();
            };
            const onMetadata = async (meta) => {
              if (!meta || !Number.isFinite(meta.totalBytes)) return;
              const remaining = Math.max(0, Number(meta.totalBytes) - Number(meta.existingBytes || 0));
              await this._ensureDiskSpace(stagingDir, remaining, limits.archiveDiskReserveBytes, '下载磁盘预检');
            };
            const streamed = await this._adapterDownloadArchive(adapter, a.originalUrl, {
              filePath: partFile,
              maxBytes: limits.maxArchiveBytes,
              timeoutMs: limits.archiveTimeoutMs,
              signal: job._controller?.signal,
              onProgress,
              onMetadata,
            });
            if (streamed) return streamed;
            // 兼容未实现流式图包下载的适配器：既有缓冲路径落盘（Kemono/Pawchive 已走上面的流式路径）
            const dl = await this._adapterDownload(adapter, a.originalUrl, {
              maxBytes: limits.maxArchiveBytes,
              timeoutMs: limits.archiveTimeoutMs,
              signal: job._controller?.signal,
              onProgress,
            });
            if (!Buffer.isBuffer(dl?.buffer)) throw new HttpError(502, 'archive_download_failed', `图包 ${archiveName} 下载内容为空`);
            if (dl.buffer.length > 0) await fsp.writeFile(partFile, dl.buffer);
            return { size: dl.buffer.length };
          };
          let refreshedDeferred = false;
          const expiredDeferred = archive.deferred === true && (Number.isFinite(Number(archive.tempExpiresAt)) && Date.now() >= Number(archive.tempExpiresAt));
          if (archive.deferred === true && (!archive.originalUrl || expiredDeferred)) {
            archive = await fetchRefreshedDeferred();
            refreshedDeferred = true;
            job.updatedAt = new Date().toISOString();
          }
          let archiveDl = null; let downloadErr = null;
          try {
            archiveDl = await downloadArchive(archive);
          } catch (err) {
            if (job._cancelRequested) throw new HttpError(499, 'job_canceled', '任务已取消');
            const retryableDeferredAuth = archive.deferred === true && !refreshedDeferred && err instanceof HttpError
              && ['upstream_forbidden', 'upstream_gone', 'upstream_not_found'].includes(err.code); // 401/403→forbidden、410→gone（含 404 兜底）；网络/超时/限流/过大不刷新重试
            if (retryableDeferredAuth) {
              try {
                archive = await fetchRefreshedDeferred();
                refreshedDeferred = true;
                job.updatedAt = new Date().toISOString();
                archiveDl = await downloadArchive(archive); // 同一 .part 文件：新链接支持 Range 则续传，返回 200 则安全重下
              } catch (err2) {
                if (job._cancelRequested) throw new HttpError(499, 'job_canceled', '任务已取消');
                downloadErr = err2;
              }
            } else { downloadErr = err; }
          }
          if (downloadErr) {
            if (job._cancelRequested) throw new HttpError(499, 'job_canceled', '任务已取消');
            if (downloadErr instanceof HttpError && downloadErr.code === 'disk_full') throw downloadErr;
            if (downloadErr instanceof HttpError && (downloadErr.code === 'download_too_large' || downloadErr.code === 'archive_too_large' || downloadErr.status === 413)) {
              // Content-Length/Content-Range 总长在读取响应体前即被拒绝；流式累计超限也立即销毁请求并清理。
              throw new HttpError(413, 'archive_too_large', `图包 ${archiveName} 超过大小上限 ${limits.maxArchiveBytes} 字节`);
            }
            const wrapped = new HttpError(502, 'archive_download_failed', `图包 ${archiveName} 下载失败：${String(downloadErr?.message || '网络错误').slice(0, 200)}`);
            wrapped.causeCode = downloadErr?.code || '';
            throw wrapped;
          }
          let partStat = null;
          try { partStat = await fsp.stat(partFile); } catch { partStat = null; }
          if (!partStat || !(partStat.size > 0)) throw new HttpError(502, 'archive_download_failed', `图包 ${archiveName} 下载内容为空`);
          if (partStat.size > limits.maxArchiveBytes) throw new HttpError(413, 'archive_too_large', `图包 ${archiveName} 超过大小上限 ${limits.maxArchiveBytes} 字节`);
          await fsp.rename(partFile, zipFile);
          receivedSoFar += partStat.size;
          job.receivedBytes = receivedSoFar;
          job.progress.doneBytes = partStat.size;
          job.progress.totalBytes = partStat.size;
          this._bump(job);
          this._schedulePersistJobs({ immediate: true });

          job.progress.phase = 'archive_extract';
          job.progress.done = 0;
          this._bump(job);
          this._schedulePersistJobs({ immediate: true });
          await new Promise((resolve) => setTimeout(resolve, 25)); // 让轮询/UI 有机会观察到 archive_extract 阶段（短暂让出）
          this._throwIfCanceled(job);
          let extracted;
          try {
            extracted = await extractZipImagesToDir(zipFile, extractDir, {
              maxEntries: limits.maxArchiveEntries,
              maxUncompressedBytes: limits.maxArchiveUncompressedBytes,
              signal: job._controller?.signal,
              onCentralParsed: async (info) => {
                job.progress.archiveImageCount = info.imageEntryCount;
                job.progress.total = info.imageEntryCount; // 中央目录解析出图包内图片数后更新 total（随后去重/追加直出 extras 后以最终页数为准）
                job.updatedAt = new Date().toISOString();
                this._schedulePersistJobs();
              },
              ensureDiskSpace: async (bytes) => {
                await this._ensureDiskSpace(stagingDir, bytes, limits.archiveDiskReserveBytes, '解压磁盘预检');
              },
              onImageExtracted: async (info) => {
                if (runtimeAlive(this, job) === false) return;
                job.progress.done = info.extractedCount;
                job.updatedAt = new Date().toISOString();
                this._schedulePersistJobs();
              },
            });
          } catch (err) {
            if (job._cancelRequested || err?.code === 'job_canceled') throw new HttpError(499, 'job_canceled', '任务已取消');
            if (err instanceof ArchiveError) throw new HttpError(err.code === 'archive_too_large' ? 413 : 400, err.code, `图包 ${archiveName}：${err.message}`);
            if (err?.code === 'ENOSPC') throw new HttpError(507, 'disk_full', '磁盘空间不足，保存失败');
            throw err;
          }
          // 解压完整成功后立即删除源 zip 释放空间（失败/取消时由 stagingDir 统一清理 .part/.zip/临时解压目录）
          await fsp.rm(zipFile, { force: true }).catch(() => {});
          if (!Array.isArray(extracted.images) || extracted.images.length === 0) {
            throw new HttpError(400, 'archive_invalid', `图包 ${archiveName} 内没有可提取的图片（仅支持图片扩展名，忽略目录/隐藏/__MACOSX）`);
          }
          // 自然数字排序（1..40 而非字典序 1,10,2）；同 hash/CRC 去重（zip 内部与多图包之间）；只保留文件路径不保留图片 Buffer
          extracted.images.sort((a, b) => compareArchiveNames(a.name, b.name) || (a.index - b.index));
          let uniqueInArchive = 0;
          for (const img of extracted.images) {
            const magicExt = sniffImageExt(img.head);
            if (!magicExt) throw new HttpError(400, 'archive_invalid', `图包 ${archiveName} 内条目 ${img.name} 不是受支持的图片格式`);
            const sha256 = img.sha256;
            if (seenArchiveHashes.has(sha256)) {
              if (img.filePath) await fsp.rm(img.filePath, { force: true }).catch(() => {});
              continue;
            }
            seenArchiveHashes.add(sha256);
            uniqueInArchive += 1;
            archiveImages.push({
              filePath: img.filePath,
              ext: magicExt === 'jpeg' ? 'jpg' : magicExt,
              originalName: String(img.name || '').slice(0, 240),
              quality: 'original',
              size: img.size,
              sha256,
              archiveName,
            });
          }
          if (uniqueInArchive === 0) throw new HttpError(400, 'archive_invalid', `图包 ${archiveName} 内没有可用的唯一图片`);
          archivesIncluded.push({ name: archiveName, imageCount: uniqueInArchive });
        }

        // 3) 去重汇总：zip 图包图片（自然排序）在前；直出图若内容 hash 不在图包内则按原顺序追加（不在 zip 内才追加）
        const directExtras = directDownloaded.filter((d) => !seenArchiveHashes.has(d.sha256));
        const finalPlan = [...archiveImages, ...directExtras.map((d) => ({ ...d, archiveName: null }))];
        if (finalPlan.length > limits.maxPages) {
          throw new HttpError(400, 'too_many_pages', `作品最终页数 ${finalPlan.length}（图包提取 + 直出追加）超过上限 ${limits.maxPages}`);
        }
        if (finalPlan.length === 0) throw new HttpError(400, 'archive_invalid', '图包与直出图均未产生可用图片');
        finalPagesCount = finalPlan.length;
        job.progress.total = finalPagesCount;
        job.progress.done = 0;
        this._bump(job);
        await new Promise((resolve) => setTimeout(resolve, 15)); // 图包解析/去重完成：archive_extract 阶段可观察到最终页数 total（例 40）
        job.progress.phase = 'finalizing';
        this._bump(job);
        this._schedulePersistJobs({ immediate: true });
        await new Promise((resolve) => setTimeout(resolve, 15)); // 让轮询/UI 有机会观察到 finalizing 阶段与最终页数
        this._throwIfCanceled(job);
        for (let index = 0; index < finalPlan.length; index += 1) {
          this._assertAlive();
          this._throwIfCanceled(job);
          const item = finalPlan[index];
          const file = `p${index}.${item.ext}`;
          const dest = path.join(tmpDir, file);
          if (item.filePath) await fsp.rename(item.filePath, dest);
          else if (item.rawFile) await fsp.rename(item.rawFile, dest);
          else if (item.buffer) await fsp.writeFile(dest, item.buffer);
          qualities[item.quality] = (qualities[item.quality] || 0) + 1;
          totalBytes += item.size;
          pagesOut.push({ page: index, file, originalName: item.originalName || `p${index}.${item.ext}`, quality: item.quality });
          job.progress.done = index + 1;
          job.receivedBytes = totalBytes;
          this._bump(job);
          this._schedulePersistJobs();
        }
        try { await fsp.rm(rawDir, { recursive: true, force: true }); } catch { /* 临时 raw 清理失败不影响最终提交（不在 pages 中） */ }
        await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => { /* 临时包/临时解压目录清理失败由 finally 兜底重试 */ });
        job._stagingDir = null;
        archiveIncluded = true;
      }

      const now = new Date().toISOString();
      const freshSource = fresh.source || source;
      const prevMeta = repair ? await this._readSavedWorkJson(targetDir) : null;
      const workJson = {
        schema: 1,
        id: fresh.id || workId,
        source: freshSource,
        sourceId: String(fresh.sourceId || sourceId),
        title: fresh.title || `作品 ${sourceId}`,
        author: fresh.author || sub.displayName || null,
        authorId: fresh.authorId || sub.userId || null,
        sourceUrl: fresh.sourceUrl || adapter.sourceUrlFor(targetInfo, sourceId),
        cover: pagesOut[0].file,
        pageCount: pagesOut.length,
        pages: pagesOut.map((page) => ({
          page: page.page,
          file: page.file,
          originalName: page.originalName,
          quality: page.quality,
        })),
        missingPages: [],
        tags: Array.isArray(fresh.tags) ? fresh.tags : [],
        createTime: fresh.createTime || null,
        state: 'local',
        subscriptionId: job.subscriptionId,
        savedAt: (repair && prevMeta && prevMeta.savedAt) || now,
        createdAt: (repair && prevMeta && prevMeta.createdAt) || now,
        updatedAt: now,
      };
      if (repair && prevMeta) workJson.repairedAt = now;
      if (skippedDirectCount > 0) {
        workJson.skippedDirectCount = skippedDirectCount;
        workJson.skippedDirectWarning = '部分直出预览已失效，已按图包保存完整图片';
      }
      if (archiveIncluded) {
        workJson.archiveIncluded = true;
        workJson.archiveCount = archivesIncluded.length;
        workJson.archivesIncluded = archivesIncluded;
        workJson.unsupportedArchives = Array.isArray(fresh.unsupportedArchives) ? fresh.unsupportedArchives : [];
      }
      if (typeof fresh.xRestrict === 'number') workJson.xRestrict = fresh.xRestrict;
      else if (fresh.r18 === true) workJson.xRestrict = 1;
      if (typeof fresh.illustType === 'number') workJson.illustType = fresh.illustType;
      if (fresh.service) workJson.service = fresh.service;
      if (fresh.userId) workJson.userId = fresh.userId;
      if (fresh.postId) workJson.postId = fresh.postId;
      if (fresh.r18 === true) workJson.nsfw = true;
      if (fresh.published) workJson.published = fresh.published;
      await fsp.writeFile(path.join(tmpDir, 'work.json'), `${JSON.stringify(workJson, null, 2)}\n`, 'utf8');

      const archivePatch = archiveIncluded
        ? { pageCount: pagesOut.length, archivesIncluded, archiveCount: archivesIncluded.length }
        : null;

      // 原子提交：临时目录 → 正式目录。普通新保存目标若在下载期间出现，按幂等/冲突规则处理。
      this._throwIfCanceled(job);
      job._committing = true; // 进入提交窗口后取消 API 返回 409 job_not_cancelable（避免提交到一半取消造成状态歧义）
      const existingAfter = await this._inspectExisting(sourceId, targetDir, workId, source);
      if (existingAfter.exists && !existingAfter.valid) {
        throw new HttpError(409, 'work_dir_conflict', `目标目录 works/${dirName} 已存在但不是同一作品（${existingAfter.reason || '内容不符'}），为保护已有文件未覆盖`);
      }
      if (existingAfter.exists && !repair) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        job._tmpDir = null;
        job._renamed = false;
        job.result = {
          saved: true,
          alreadySaved: true,
          repaired: false,
          workId: job.workId,
          subscriptionId: job.subscriptionId,
          workDir: `works/${dirName}`,
          pageCount: pagesOut.length,
          quality: qualities,
          fallbacks: job._fallbacks || [],
          warning: null,
        };
        await this._rescanForSavedWork(job);
        await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id });
        job.status = 'done';
        return;
      }

      // R58 修复：旧目录先改名为隐藏备份 → 新目录 rename 到位；索引/缓存更新失败则回滚旧目录，成功后删除备份
      let backupDir = null;
      if (repair && existingAfter.exists) {
        backupDir = path.join(worksDir, `.bak-${dirName}-${job.id}`);
        await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
        await fsp.rename(targetDir, backupDir);
        try {
          await fsp.rename(tmpDir, targetDir);
        } catch (err) {
          await fsp.rename(backupDir, targetDir).catch(() => {});
          throw err;
        }
        job._renamed = true;
        job._tmpDir = null;
        job._backupDir = backupDir;
      } else {
        await fsp.rename(tmpDir, targetDir);
        job._renamed = true;
        job._tmpDir = null;
      }

      try {
        // job done 返回前确认 /api/wallpapers 与 /api/export 已含新 Work，且页数为最终页数（修复后 40）
        await this._rescanForSavedWork(job, pagesOut.length);
        await this._markSaved(job.subscriptionId, sourceId, { jobId: job.id, ...(archivePatch ? { archive: archivePatch } : {}) });
      } catch (err) {
        if (repair && backupDir) {
          // 回滚：移走新目录，恢复旧目录并重扫旧索引；旧作品/旧 work.json 不丢
          try {
            await fsp.rm(targetDir, { recursive: true, force: true });
            await fsp.rename(backupDir, targetDir);
            await this.api.rescan(this.runtime).catch(() => {});
          } catch (rollbackErr) {
            this.warn(`[subscriptions] 图包修复回滚失败：${rollbackErr?.message || rollbackErr}`);
          }
          job._renamed = false;
          job._backupDir = null;
        }
        throw err;
      }
      if (backupDir) await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      job._backupDir = null;

      job.result = {
        saved: true,
        alreadySaved: false,
        repaired: repair,
        workId: job.workId,
        subscriptionId: job.subscriptionId,
        workDir: `works/${dirName}`,
        pageCount: pagesOut.length,
        sizeBytes: totalBytes,
        quality: qualities,
        fallbacks: job._fallbacks || [],
        warning: skippedDirectCount > 0 ? '部分直出预览已失效，已按图包保存完整图片' : null,
        skippedDirectCount,
        archiveIncluded,
        archivesIncluded,
        archiveCount: archivesIncluded.length,
      };
      // R61.2：Pixiv 收藏同步——本地落盘成功后不阻塞 done；初始 pending/skipped，后台尝试 add，失败不撤销本地成功
      if (this.runtime.pixivAccount && source === 'pixiv') {
        try { const fs = await this.runtime.pixivAccount.prepareFavoriteSync(job); if (fs) job.result.favoriteSync = fs; } catch { /* ignore */ }
      }
      job.status = 'done';
      if (this.runtime.pixivAccount && source === 'pixiv') {
        try { Promise.resolve(this.runtime.pixivAccount.commitFavoriteSync(job)).catch(() => {}); } catch { /* ignore */ }
      }
    } catch (err) {
      const wasCanceled = job._cancelRequested === true || err?.code === 'job_canceled';
      job._pendingTerminalStatus = wasCanceled ? 'canceled' : 'failed';
      if (wasCanceled) {
        job.error = null;
        job.result = null;
      } else {
        job.error = this._mapJobError(err);
      }
      job._committing = false;
      if (job._tmpDir && !job._renamed) {
        await fsp.rm(job._tmpDir, { recursive: true, force: true }).catch(() => {});
        job._tmpDir = null;
      }
      if (job._stagingDir) {
        // 失败/取消：临时 .part、zip 与临时解压目录必须清理完才允许对外暴露终态
        await fsp.rm(job._stagingDir, { recursive: true, force: true }).catch(() => {});
        job._stagingDir = null;
      }
      if (job._backupDir) {
        // 尚未成功提交/已回滚：备份目录不应残留（若仍在则尝试恢复）
        try {
          if (await fsp.access(job._backupDir).then(() => true).catch(() => false)) {
            const existsTarget = await fsp.stat(targetDir).then(() => true).catch(() => false);
            if (!existsTarget) await fsp.rename(job._backupDir, targetDir);
            else await fsp.rm(job._backupDir, { recursive: true, force: true });
          }
        } catch { /* ignore */ }
        job._backupDir = null;
      }
      // 终态必须在临时/备份清理完成后才对外可见，避免轮询方看到 failed/canceled 时残留 .tmp-* 目录
      job.status = job._pendingTerminalStatus || 'failed';
      job._pendingTerminalStatus = null;
    } finally {
      if (job._stagingDir) {
        await fsp.rm(job._stagingDir, { recursive: true, force: true }).catch(() => {});
        job._stagingDir = null;
      }
      job._committing = false;
      job._canceling = false;
      job.finishedAt = new Date().toISOString();
      this._bump(job);
      if (this.activeByWork.get(job.workId) === job) this.activeByWork.delete(job.workId);
      if (job.status === 'canceled' && this.lastJobByWork.get(job.workId) === job) this.lastJobByWork.delete(job.workId);
      this._trimJobs();
      // 终态（done/failed/canceled）立即落盘；重启后旧 jobId 仍可查询到最终状态
      this._schedulePersistJobs({ immediate: true });
    }
  }

  /** R59：活动新保存任务（queued/running、非 repair、索引尚无该 workId）→ 壁纸列表占位条目（置前；不含路径/页面/上游 URL） */
  getPendingWallpapers() {
    const jobs = [];
    if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'queued')) jobs.push(this.activeJob);
    for (const job of this.queue) jobs.push(job);
    const items = [];
    for (const job of jobs) {
      if (job._forceRepair === true) continue;
      if (job.status !== 'queued' && job.status !== 'running') continue;
      if (this.runtime.state.wallpapers.has(job.workId)) continue;
      items.push({
        id: job.workId,
        type: 'Work',
        pending: true,
        pendingState: job.status === 'running' ? 'downloading' : 'queued',
        jobId: job.id,
        title: job.title || `作品 ${job.sourceId}`,
        author: job.author || null,
        source: job.source || 'pixiv',
        sourceId: job.sourceId,
        subscriptionId: job.subscriptionId,
        progress: JSON.parse(JSON.stringify(job.progress || { done: 0, total: 0 })),
        queuePosition: this._queuePosition(job),
        repair: false,
        hasArchives: job.hasArchives === true,
      });
    }
    return items;
  }

  _clearJobStateForWork(workId) {
    const active = this.activeByWork.get(workId);
    if (active && !['queued', 'running'].includes(active.status)) this.activeByWork.delete(workId);
    if (this.lastJobByWork.get(workId)) this.lastJobByWork.delete(workId);
  }

  /** R59：删除前取消该 work 的 queued/running 任务并等待其真正结束（临时目录清理/回滚完成） */
  async cancelActiveForWork(workId) {
    const job = this.activeByWork.get(workId);
    if (!job) return null;
    try { this.cancelJob(job.id); } catch (err) {
      if (err?.code !== 'job_not_cancelable') throw err;
    }
    const start = Date.now();
    while ((job.status === 'queued' || job.status === 'running') && Date.now() - start < 30000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (job.status === 'queued' || job.status === 'running') throw new HttpError(409, 'job_cancel_timeout', '取消进行中的任务超时，请稍后重试');
    return job;
  }

  /** R59：删除/取消喜欢后清订阅缓存 saved/liked（以及 like preferences）；返回是否发生变化；不删作品元数据/订阅 */
  async _clearSavedCacheForWorkIds(workIds, { includePreferences = true } = {}) {
    const ids = new Set(Array.isArray(workIds) ? workIds.map((x) => String(x)) : []);
    if (ids.size === 0) return false;
    let changed = false;
    await this._locked(async () => {
      const subs = this._subs();
      for (const sub of subs) {
        const id = sub && sub.id;
        if (!id || !SUB_ID_RE.test(id)) continue;
        const cache = await this._readCache(id);
        if (!cache || !Array.isArray(cache.works)) continue;
        let cacheChanged = false;
        for (const work of cache.works) {
          if (!work) continue;
          let wId = null;
          try { wId = this._workIdFor(sub, String(work.sourceId)); } catch { wId = work.savedWorkId || null; }
          if (!ids.has(wId) && !ids.has(work.savedWorkId)) continue;
          const had = work.liked === true || work.saved === true || work.savedAt || work.savedWorkId || work.error || work.progress || work.repairing === true || work.needsArchiveRepair === true || work.archiveIncluded === true;
          if (!had) continue;
          delete work.savedAt;
          delete work.savedWorkId;
          work.liked = false;
          work.saved = false;
          work.inLibrary = false;
          delete work.saveState;
          work.error = null;
          work.progress = null;
          work.repairing = false;
          work.repairError = null;
          work.archiveIncluded = false;
          work.needsArchiveRepair = false;
          cacheChanged = true;
          changed = true;
        }
        if (cacheChanged) {
          try { await this._writeCache(id, cache); } catch (err) { this.warn(`[subscriptions] 清理订阅缓存失败（${id}）：${err.message}`); }
        }
      }
      if (includePreferences) {
        try {
          const prefs = this.runtime.feedStore.snapshot('preferences');
          const filtered = prefs.filter((p) => !(p && p.kind === 'like' && ids.has(String(p.workId))));
          if (filtered.length !== prefs.length) {
            await this.runtime.feedStore.set('preferences', filtered);
            changed = true;
          }
        } catch { /* preferences 清理失败不影响删除 */ }
      }
    });
    // R59：同时清除该 work 的终态 lastJobByWork（否则 done 任务会让 _publicWork 仍显示 saved/downloading 旧进度）
    for (const id of ids) this._clearJobStateForWork(id);
    return changed;
  }

  /**
   * R59：DELETE /api/subscriptions/:id/works/:sourceId/save —— 取消喜欢并清除。
   * 有活动任务：先取消并等待；repair/已有旧保存目录保留（action=canceled, cleared=false）；普通新任务取消后可再次 like（action=canceled）。
   * 无活动任务且已保存/indexed：安全删除 Work 目录 + rescan + 清缓存/偏好（action=deleted）；否则仅清缓存/返回 none（幂等）。
   */
  async clearSaved(subscriptionId, rawSourceId, { keepBookmark = false } = {}) {
    if (typeof subscriptionId !== 'string' || !SUB_ID_RE.test(subscriptionId)) throw notFound('subscription_not_found', '没有该订阅');
    const sub = this._findSub(subscriptionId);
    if (!sub) throw notFound('subscription_not_found', '没有该订阅');
    const source = sub.source || 'pixiv';
    const adapter = this._adapter(source);
    const sourceId = String(rawSourceId ?? '');
    if (!this._isValidSourceId(source, sourceId)) throw badRequest('invalid_work_id', `非法作品 id（来源 ${source}）`);
    const targetInfo = this._targetInfo(sub);
    const workId = adapter.workIdFor(targetInfo, sourceId);
    try { if (this.api && typeof this.api.ensureScanned === 'function') await this.api.ensureScanned(this.runtime); } catch { /* 下面仍按已索引状态/目录兜底 */ }
    const active = this.activeByWork.get(workId) || null;
    if (active && (active.status === 'queued' || active.status === 'running')) {
      const jobId = active.id;
      let cancelErr = null;
      try { this.cancelJob(jobId); } catch (err) { cancelErr = err; }
      const start = Date.now();
      while ((active.status === 'queued' || active.status === 'running') && Date.now() - start < 30000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (active.status === 'queued' || active.status === 'running') {
        throw cancelErr || new HttpError(409, 'job_cancel_timeout', '取消进行中的任务超时，请稍后重试');
      }
      if (active.status === 'canceled') {
        const oldIndexed = this.runtime.state.wallpapers.has(workId);
        if (active._forceRepair === true || oldIndexed) {
          // 保留旧已保存作品/缓存（repair 取消保留旧 saved/needsArchiveRepair=true）
          return { ok: true, cleared: false, action: 'canceled', jobId, workId, subscriptionId };
        }
        // 普通新保存任务已取消（无旧目录）：清 liked/saved 缓存状态并允许再次 like
        const changed = await this._clearSavedCacheForWorkIds([workId], { includePreferences: true });
        this._clearJobStateForWork(workId);
        return { ok: true, cleared: true, action: 'canceled', jobId, workId, subscriptionId, ...(changed ? {} : { previouslyUnsaved: true }) };
      }
      // 任务在取消前已提交完成/失败：继续按无活动任务处理（done 已保存→删除新落盘；失败→清缓存）
    }
    this._clearJobStateForWork(workId);
    const indexed = this.runtime.state.wallpapers.has(workId);
    if (indexed) {
      const rawResults = await this.api.deleteWallpapersInRuntime(this.runtime, [workId], { syncSubscriptions: false, syncFavorites: false, keepBookmark });
      const item = Array.isArray(rawResults) ? rawResults[0] : null;
      if (!item || !item.ok) {
        const err = new HttpError(item?.status || 500, item?.code || 'delete_failed', item?.message || '删除已保存作品失败');
        throw err;
      }
      await this._clearSavedCacheForWorkIds([workId], { includePreferences: true });
      let fav = null;
      if (this.runtime.pixivAccount && typeof this.runtime.pixivAccount.onLocalRemoved === 'function' && source === 'pixiv') {
        try { fav = await this.runtime.pixivAccount.onLocalRemoved('pixiv', sourceId, { keepBookmark: keepBookmark === true }); } catch (err) { fav = { favoriteSync: { state: 'failed', action: 'delete', error: { code: err?.code || 'favorite_sync_failed', message: String(err?.message || 'Pixiv 收藏取消失败').slice(0, 200) } }, keptBookmark: false }; }
      }
      return { ok: true, cleared: true, action: 'deleted', deletedFiles: item.removedFiles, freedBytes: item.freedBytes, workId, subscriptionId, ...(fav || {}) };
    }
    const changed = await this._clearSavedCacheForWorkIds([workId], { includePreferences: true });
    return { ok: true, cleared: changed, action: 'none', workId, subscriptionId };
  }

  /** 标记喜欢/已保存：订阅缓存条目 + preferences（per-profile）；幂等 */
  async _markSaved(subscriptionId, sourceId, meta) {
    await this._locked(async () => {
      if (!SUB_ID_RE.test(subscriptionId)) return;
      const now = new Date().toISOString();
      const sub = this._findSub(subscriptionId);
      const source = sub?.source || 'pixiv';
      const workId = sub ? this._workIdFor(sub, sourceId) : `${source}:${sourceId}`;
      const adapter = this._adapter(source);
      const cache = await this._readCache(subscriptionId);
      let cacheWork = null;
      if (cache && Array.isArray(cache.works)) {
        let changed = false;
        for (const work of cache.works) {
          if (!work || String(work.sourceId) !== String(sourceId)) continue;
          cacheWork = work;
          const r18 = this._isR18(work);
          if (work.liked !== true || work.saved !== true || !work.savedAt || work.savedWorkId !== workId) {
            work.liked = true;
            work.saved = true;
            work.savedAt = work.savedAt || now;
            work.savedWorkId = workId;
            work.thumbnail = work.thumbnail || `/thumbs/${subscriptionId}/${sourceId}${r18 ? '?includeR18=1' : ''}`;
            changed = true;
          }
          // R58：图包提取/修复完成后更新订阅缓存（pageCount=最终页数、archivesIncluded、archiveIncluded=true、needsArchiveRepair 由公开 DTO 派生为 false）
          const ap = meta && meta.archive && typeof meta.archive === 'object' ? meta.archive : null;
          if (ap) {
            const nextPageCount = Number(ap.pageCount) || 0;
            if (work.archiveIncluded !== true || work.pageCount !== nextPageCount || JSON.stringify(work.archivesIncluded || []) !== JSON.stringify(ap.archivesIncluded || [])) {
              work.archiveIncluded = true;
              work.archivesIncluded = Array.isArray(ap.archivesIncluded) ? ap.archivesIncluded : [];
              work.archiveCount = Number(ap.archiveCount) || work.archivesIncluded.length || work.archiveCount || 0;
              work.hasArchives = true;
              work.pageCount = nextPageCount;
              work.supported = true;
              work.unsupportedReason = null;
              work.archiveIncludedAt = now;
              changed = true;
            }
          }
        }
        if (changed) await this._writeCache(subscriptionId, cache);
      }
      const prefs = this.runtime.feedStore.snapshot('preferences');
      const likeId = `like:${workId}`;
      const index = prefs.findIndex((item) => item && item.id === likeId);
      const prev = index >= 0 ? prefs[index] : null;
      let sourceUrl = '';
      if (cacheWork && cacheWork.sourceUrl) sourceUrl = cacheWork.sourceUrl;
      else if (sub) {
        try { sourceUrl = this._sourceUrlFor(sub, sourceId); } catch { sourceUrl = ''; }
      }
      const entry = {
        ...(prev && typeof prev === 'object' ? prev : {}),
        id: likeId,
        kind: 'like',
        source,
        sourceId: String(sourceId),
        workId,
        sourceUrl,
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
