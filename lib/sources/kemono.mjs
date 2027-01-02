// Kemono 用户订阅源适配器（MVP，主要面向 Patreon 创作者；兼容 Kemono 其它 service）。
//
// 上游（公开资料来自 gallery-dl / KToolBox，未访问真实站点；mock 测试验证）：
//   GET {KEMONO_BASE_URL}/api/v1/<service>/user/<userId>              创作者资料
//   GET {KEMONO_BASE_URL}/api/v1/<service>/user/<userId>/posts?o=<n>  帖子列表（50/页；o 为偏移）
//   GET {KEMONO_BASE_URL}/api/v1/<service>/post/<postId>              帖子详情
// 帖子字段：id/user/service/title/content/published/file{name,path}|null/attachments[{name,path}]/flags{nsfw...}
// 媒体 URL：{KEMONO_FILE_BASE}/data<file.path>（path 形如 /5b/74/<hash>.jpg；默认 FILE_BASE 同 BASE_URL）。
//
// 分页稳健性（参考 gallery-dl PR #6931）：官方 posts 接口在 o=0 与 o=（空）时可能相差几条最新帖。
// 本适配器先探测一次 `/posts?o=`（空），再从 `o=0,50,100...` 拉取官方分页；按 post id 去重合并，
// 不因短页提前停止（继续固定步长直到空页/达到上限），避免漏掉最新/中间帖子。
//
// 每个帖子视为一件作品；仅主 file 与 attachments 中的图片/动图（jpg/jpeg/png/gif/webp/avif/bmp/jfif）作为 pages，
// 主 file 优先、其后 attachments 按原顺序；非图片（zip/pdf/psd/mp4/webm…）忽略；无可播放图片 → supported:false。
// 可选凭证：KEMONO_COOKIE（只留内存/服务端，不打印/不返回/不落 profile）；可选 KEMONO_USER_AGENT 覆盖 UA。
// 全部真实网络测试只用 KEMONO_BASE_URL/KEMONO_FILE_BASE 指向本地 mock；不访问真实 kemono.cr。

import fs from 'node:fs';
import path from 'node:path';
import { HttpError, badRequest } from '../errors.mjs';
import { httpRequest, downloadToFile } from '../http-client.mjs';
import { ARCHIVE_EXT_SET, UNSUPPORTED_ARCHIVE_EXT_SET } from '../zip-archive.mjs';

const DEFAULT_BASE = 'https://pawchive.pw';
const DEFAULT_SITE = 'https://pawchive.pw';
const LEGACY_SITE = 'https://kemono.cr';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_APP_UA = 'LiveWallpaper3-Server/1.0 (self-hosted; +https://github.com/monologconnor/livewallpaper-server)';
const PAWCHIVE_ROOTS = ['pawchive.pw'];
const LEGACY_ROOTS = ['kemono.cr', 'kemono.su', 'kemono.party'];
const MEDIA_ROOTS = [...LEGACY_ROOTS, ...PAWCHIVE_ROOTS];

/** Kemono 支持的 service 白名单（MVP 至少 patreon；其余按站点常见路径放行） */
export const KEMONO_SERVICES = Object.freeze(['patreon', 'fanbox', 'fantia', 'gumroad', 'subscribestar', 'discord', 'dlsite', 'boosty', 'afdian']);
const SERVICE_SET = new Set(KEMONO_SERVICES);
const SERVICE_RE = /^[a-z0-9_-]{1,32}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POST_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const IMAGE_EXT_SET = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'jfif']);
const HOSTS = new Set(['pawchive.pw', 'www.pawchive.pw', 'kemono.cr', 'www.kemono.cr', 'kemono.su', 'www.kemono.su', 'kemono.party', 'www.kemono.party']);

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

function safeBaseUrl(raw, fallback) {
  const text = cleanText(raw);
  if (!text) return fallback;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    return text.replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

function normalizeUpstreamUrl(value, base) {
  const raw = cleanText(value);
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw, `${base}/`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

function normalizeDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extOf(value) {
  const raw = cleanText(value);
  const clean = raw.split(/[?#]/)[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return '';
  return clean.slice(dot + 1).toLowerCase();
}

/** 把 targetInfo 归一化：接受字符串（service:userId 或 URL）或对象 {target,userId,service} */
function normalizeTargetInfo(input) {
  if (isPlainObject(input)) {
    let service = cleanText(input.service).toLowerCase();
    let userId = cleanText(input.userId);
    if ((!service || !userId) && cleanText(input.target)) {
      const parsed = parseKemonoTarget(input.target);
      service = service || parsed.service;
      userId = userId || parsed.userId;
    }
    if (!SERVICE_SET.has(service)) { const e = badRequest('unsupported_service', `不支持的 Kemono service：${service || '（空）'}`); e.details = { service }; throw e; }
    if (!USER_ID_RE.test(userId)) throw badRequest('invalid_target', 'Kemono 用户 ID 非法');
    return { target: `${service}:${userId}`, service, userId };
  }
  return parseKemonoTarget(input);
}

/**
 * 解析 Kemono 目标。
 * 接受：`https://kemono.cr/<service>/user/<userId>`（可无协议/尾斜杠/query/www/旧镜像域）、`<service>:<userId>`、纯数字（按 patreon）。
 * 拒绝：帖子链接 `/<service>/user/<id>/post/<postId>`、非白名单 service、路径穿越/非法字符。
 * @param {any} input
 * @param {{service?:string,userId?:string}} [extra]
 * @returns {{target:string,service:string,userId:string}}
 */
export function parseKemonoTarget(input, extra = {}) {
  let raw = typeof input === 'number' && Number.isInteger(input) && input > 0
    ? String(input)
    : typeof input === 'string' ? input.trim() : '';
  if (!raw && isPlainObject(extra) && cleanText(extra.service) && extra.userId !== undefined && extra.userId !== null) {
    raw = `${cleanText(extra.service)}:${String(extra.userId).trim()}`;
  }
  if (!raw) throw badRequest('invalid_target', '请填写 Kemono 创作者主页链接（如 https://kemono.cr/patreon/user/146566587）或 service:userId');
  if (raw.length > 2048) throw badRequest('invalid_target', 'Kemono 目标过长');

  // service:userId
  let m = /^([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(raw);
  if (m) {
    const service = m[1].toLowerCase();
    if (!SERVICE_SET.has(service)) { const e = badRequest('unsupported_service', `不支持的 Kemono service：${service}（支持：${KEMONO_SERVICES.join('/')}）`); e.details = { service }; throw e; }
    if (!USER_ID_RE.test(m[2])) throw badRequest('invalid_target', 'Kemono 用户 ID 非法');
    return { target: `${service}:${m[2]}`, service, userId: m[2] };
  }
  // 纯数字：默认按 patreon 处理（兼容只粘贴 Patreon 创作者 ID）
  if (/^\d{1,64}$/.test(raw)) return { target: `patreon:${raw}`, service: 'patreon', userId: raw };

  // 允许省略协议（kemono.cr/<service>/user/<id>）
  let candidate = raw;
  if (/^(?:www\.)?(?:pawchive\.pw|kemono\.(?:cr|su|party))\//i.test(candidate)) candidate = `https://${candidate}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw badRequest('invalid_target', 'Pawchive/Kemono 目标应为创作者主页链接（https://pawchive.pw/<service>/user/<userId>）或 service:userId');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest('invalid_target', 'Kemono 链接只支持 http/https');
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) throw badRequest('invalid_target', '只支持 pawchive.pw（或旧 kemono.cr / kemono.su / kemono.party）的创作者主页链接');
  if (/^\/[A-Za-z0-9_-]+\/user\/[^/]+\/post\/[^/]+\/?$/.test(url.pathname)) {
    throw badRequest('invalid_post_url', '这是帖子链接；请填写 Pawchive/Kemono 创作者主页链接（/<service>/user/<userId>）或 service:userId，而不是帖子链接');
  }
  const match = /^\/([A-Za-z0-9_-]+)\/user\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname);
  if (!match) throw badRequest('invalid_target', 'Pawchive/Kemono 创作者主页链接应形如 https://pawchive.pw/patreon/user/146566587');
  const service = match[1].toLowerCase();
  if (!SERVICE_SET.has(service)) { const e = badRequest('unsupported_service', `不支持的 Kemono service：${service}（支持：${KEMONO_SERVICES.join('/')}）`); e.details = { service }; throw e; }
  return { target: `${service}:${match[2]}`, service, userId: match[2] };
}

/** 简单并发/间隔限速器（进程内共享，独立于 Pixiv） */
class PoliteLimiter {
  constructor({ maxConcurrent, minIntervalMs }) {
    this.maxConcurrent = maxConcurrent;
    this.minIntervalMs = minIntervalMs;
    this.active = 0;
    this.queue = [];
    this.nextSlotAt = 0;
    this._timer = null;
  }
  run(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this._pump();
    });
  }
  _dump() { this._pump(); }
  _pump() {
    if (this._timer) return;
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const wait = Math.max(0, this.nextSlotAt - Date.now());
      if (wait > 0) {
        this._timer = setTimeout(() => { this._timer = null; this._pump(); }, wait);
        if (typeof this._timer.unref === 'function') this._timer.unref();
        return;
      }
      const item = this.queue.shift();
      this.active += 1;
      this.nextSlotAt = Date.now() + this.minIntervalMs;
      Promise.resolve().then(() => item.fn()).then(item.resolve, item.reject).finally(() => { this.active -= 1; this._pump(); });
    }
  }
}

function parseFileEntry(value) {
  if (value === null || value === undefined || value === '') return null;
  let obj = value;
  if (typeof obj === 'string') {
    const text = obj.trim();
    if (!text) return null;
    if (text.startsWith('{') || text.startsWith('[')) {
      try { obj = JSON.parse(text); } catch { obj = { path: text }; }
    } else {
      obj = { path: text };
    }
  }
  if (!isPlainObject(obj)) return null;
  const filePath = cleanText(obj.path) || cleanText(obj.url) || '';
  // R61.8：Pawchive 部分 zip 附件只给 deferred/temp_url/temp_expires（无 path/server/url）；保留原始字段给 normalizePost 校验/入 archives。
  const deferredRaw = obj.deferred;
  const deferred = deferredRaw === true || deferredRaw === 1 || deferredRaw === '1' || String(deferredRaw).toLowerCase() === 'true';
  const tempUrl = cleanText(obj.temp_url) || cleanText(obj.tempUrl);
  const tempExpires = cleanText(obj.temp_expires) || cleanText(obj.tempExpires);
  let name = cleanText(obj.name);
  if (!name && filePath) name = path.posix.basename(filePath.split(/[?#]/)[0]);
  if (!name && deferred && tempUrl) {
    try { const u = new URL(tempUrl); const seg = path.posix.basename(u.pathname); name = cleanText(decodeURIComponent(seg)); } catch { /* ignore */ }
  }
  if (!filePath && !name && !(deferred && tempUrl)) return null;
  // R60.1：Pawchive 旧帖 file/attachments 可能只有预览图（preview_only:true），不是可下载完整内容；保留标记供 normalizePost 排除但可用作缩略图来源
  const previewRaw = obj.preview_only !== undefined ? obj.preview_only : obj.previewOnly;
  const previewOnly = previewRaw === true || previewRaw === 1 || previewRaw === '1' || String(previewRaw).toLowerCase() === 'true';
  return { name, path: filePath, url: cleanText(obj.url), server: cleanText(obj.server), previewOnly, deferred, tempUrl, tempExpires };
}

function normalizeAttachments(value) {
  let arr = value;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr.map(parseFileEntry).filter(Boolean);
}

/**
 * 创建 Kemono 适配器实例。
 * @param {{dataDir?:string, env?:Record<string,string|undefined>, warn?:(msg:string)=>void}} options
 */
export function createKemonoAdapter({ dataDir, env = process.env, warn = console.warn } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('createKemonoAdapter 需要 dataDir');
  const baseUrl = safeBaseUrl(env.KEMONO_BASE_URL, DEFAULT_BASE);
  const fileBaseRaw = safeBaseUrl(env.KEMONO_FILE_BASE, baseUrl);
  const fileBase = fileBaseRaw.replace(/\/+$/, '');
  let baseHost = '';
  let fileBaseHost = '';
  try { baseHost = new URL(baseUrl).hostname.toLowerCase(); } catch { /* validated by safeBaseUrl */ }
  try { fileBaseHost = new URL(fileBase).hostname.toLowerCase(); } catch { /* validated */ }
  const isPawchiveHostname = (h) => PAWCHIVE_ROOTS.some((root) => h === root || h.endsWith(`.${root}`));
  // 站点模式：默认 base 为 https://pawchive.pw → pawchive 模式；KEMONO_BASE_URL 指向旧 kemono/自定义 mock 时默认按旧 Kemono 模式
  // （保留旧 mock/旧站行为）；KEMONO_SITE=pawchive|kemono 可显式覆盖（pawchive 形态 mock/镜像用 KEMONO_SITE=pawchive）。
  const siteOverride = cleanText(env.KEMONO_SITE || env.KEMONO_MODE).toLowerCase();
  const pawchiveMode = siteOverride === 'pawchive' || siteOverride === 'paw'
    ? true
    : (siteOverride === 'kemono' || siteOverride === 'legacy' ? false : isPawchiveHostname(baseHost));
  const siteLabel = pawchiveMode ? 'Pawchive' : 'Kemono';
  const sourceSite = pawchiveMode ? DEFAULT_SITE : LEGACY_SITE;

  // 缩略图独立 CDN：Pawchive 默认 https://img.pawchive.pw；旧 Kemono 域默认 https://img.kemono.cr；
  // 显式 KEMONO_THUMB_BASE 有效时总是使用该缩略图模板（mock/镜像用）；自定义 fileBase/自定义 mock 且未显式设置时回退首图原图 URL（兼容旧 mock/旧镜像）。
  const thumbBaseRaw = cleanText(env.KEMONO_THUMB_BASE);
  const explicitThumbBase = thumbBaseRaw ? safeBaseUrl(thumbBaseRaw, '') : '';
  const isRealKemonoHost = LEGACY_ROOTS.some((root) => fileBaseHost === root || fileBaseHost.endsWith(`.${root}`));
  const isRealPawchiveHost = isPawchiveHostname(fileBaseHost) || isPawchiveHostname(baseHost);
  const defaultThumbBase = pawchiveMode
    ? (isRealPawchiveHost ? 'https://img.pawchive.pw' : '')
    : (isRealKemonoHost ? 'https://img.kemono.cr' : '');
  const thumbBase = explicitThumbBase || defaultThumbBase;
  const thumbCdnEnabled = Boolean(thumbBase) && (!thumbBaseRaw || Boolean(explicitThumbBase));
  // R60.1：旧 Pawchive 附件缺 server/url 时尝试回退到 CDN n2（真实生产默认 https://n2.pawchive.pw；跟随 302 到带前缀新路径）。
  // 仅 Pawchive 模式；默认只在「真实 https 无自定义端口的 pawchive 域」启用，mock/旧 Kemono 行为不变。
  // 测试/镜像可用显式 KEMONO_PAWCHIVE_CDN_FALLBACK 覆盖（非真实域 mock 仅在显式设置时启用）。
  const fallbackEnvRaw = cleanText(env.KEMONO_PAWCHIVE_CDN_FALLBACK);
  let pawchiveFileCdnFallback = '';
  if (pawchiveMode) {
    if (fallbackEnvRaw) {
      const safeFallback = safeBaseUrl(fallbackEnvRaw, '');
      if (safeFallback) pawchiveFileCdnFallback = safeFallback.replace(/\/+$/, '');
    } else {
      try {
        const baseU = new URL(baseUrl);
        const fileU = new URL(fileBase);
        const realHostNoCustomPort = (u) => isPawchiveHostname(u.hostname.toLowerCase()) && !u.port && /^https?:$/i.test(u.protocol);
        if (realHostNoCustomPort(baseU) || realHostNoCustomPort(fileU)) pawchiveFileCdnFallback = 'https://n2.pawchive.pw';
      } catch { /* ignore */ }
    }
  }
  if (thumbBaseRaw && !explicitThumbBase) warn('[kemono] KEMONO_THUMB_BASE 无效，缩略图将回退原图 URL');
  const baseOrigin = new URL(baseUrl).origin;
  // R58.2：真实 NAS 慢速代理下 Pawchive API（详情/列表/sync 等）偶发 >15s；API 默认 15000→120000ms（2 分钟），env 可设到上限 600000ms（10 分钟）。
  const timeoutMs = envInt(env, 'KEMONO_TIMEOUT_MS', 120000, 100, 600000);
  // R58.1：真实 NAS 慢速代理实测 ~95KB/s，单张 1.8–2.2MB 原图需 20–25s+（波动会超 30s）；默认提高到 300000ms（5 分钟），env 可调，上限 1800000ms（30 分钟）。
  // 对 Pawchive 的常规 like / archive 直出图下载 / 修复 / /previews / /thumbs 都生效；旧 Kemono 模式同适配器同样使用新默认（更宽松不影响旧站）；Pixiv 独立不变。
  const imageTimeoutMs = envInt(env, 'KEMONO_IMAGE_TIMEOUT_MS', 300000, 100, 1800000);
  const maxRetries = envInt(env, 'KEMONO_MAX_RETRIES', 2, 0, 5);
  const retryBaseMs = envInt(env, 'KEMONO_RETRY_BASE_MS', 400, 0, 10000);
  const retryAfterMaxMs = envInt(env, 'KEMONO_RETRY_AFTER_MAX_MS', 5000, 0, 60000);
  // Pawchive 官方要求合理限速：默认 ≤1 请求/秒、活跃下载 ≤5（默认并发 1）；所有 API/缩略图/原图都走同一 limiter。
  // 测试/必要时 env 可覆盖（KEMONO_MIN_INTERVAL_MS / KEMONO_MAX_CONCURRENCY）；pawchive 模式并发上限仍钳制在 5。
  const maxConcurrency = envInt(env, 'KEMONO_MAX_CONCURRENCY', pawchiveMode ? 3 : 2, 1, pawchiveMode ? 5 : 8); // R59：Pawchive 实测 1 req/s 间隔不变，图片并发默认 1→3（上限 5）；旧 Kemono 2（上限 8）
  const minIntervalMs = envInt(env, 'KEMONO_MIN_INTERVAL_MS', pawchiveMode ? 1000 : 150, 0, 60000);
  const maxWorks = envInt(env, 'KEMONO_MAX_POSTS', 500, 1, 5000);
  // 真实 Kemono/Pawchive posts 列表没有 flags/nsfw 字段：缺省按 R-18 锁定（安全默认），显式 flags.nsfw:false 视为 SFW；KEMONO_ASSUME_NSFW=0 可关默认锁定
  // Pawchive 默认按 SFW 显示（无 flags 元数据 → isR18=false；用户真实反馈默认全锁过保守）；旧 Kemono 模式保持历史默认按 R-18 锁定。
  // 显式 KEMONO_ASSUME_NSFW=1/true 可恢复锁定（两种模式均生效）；显式 flags/nsfw 元数据始终优先。
  const assumeNsfwRaw = cleanText(env.KEMONO_ASSUME_NSFW).toLowerCase();
  const assumeNsfw = assumeNsfwRaw === '' ? !pawchiveMode : !['0', 'false', 'no', 'off'].includes(assumeNsfwRaw);
  const limiter = new PoliteLimiter({ maxConcurrent: maxConcurrency, minIntervalMs });

  // Pawchive 模式使用可辨识应用 UA（禁止浏览器 UA 伪装；KEMONO_APP_USER_AGENT 可覆盖带联系方式）；旧 Kemono 使用 KEMONO_USER_AGENT/KEMONO_UA 浏览器 UA + 可选旧 Cookie。
  const appUserAgent = cleanText(env.KEMONO_APP_USER_AGENT) || DEFAULT_APP_UA;
  const userAgent = pawchiveMode ? appUserAgent : (cleanText(env.KEMONO_USER_AGENT) || cleanText(env.KEMONO_UA) || DEFAULT_UA);
  const cookie = pawchiveMode ? '' : cleanText(env.KEMONO_COOKIE);

  function shouldSendCookie(targetUrl) {
    try {
      const url = new URL(targetUrl);
      if (url.origin === baseOrigin) return true;
      const host = url.hostname.toLowerCase();
      return LEGACY_ROOTS.some((root) => host === root || host.endsWith(`.${root}`));
    } catch {
      return false;
    }
  }

  function headersFor(url, kind) {
    const h = {
      'User-Agent': userAgent,
      Referer: `${baseUrl}/`,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7',
    };
    if (kind === 'image') h.Accept = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
    else h.Accept = pawchiveMode ? 'application/json, text/plain, */*' : 'text/css'; // Pawchive 官方 API 用 JSON Accept；旧 Kemono/DDoS-Guard 必须 text/css
    if (cookie && shouldSendCookie(url)) h.Cookie = cookie;
    return h;
  }

  function sleep(ms) {
    return new Promise((resolve) => { const t = setTimeout(resolve, ms); if (typeof t.unref === 'function') t.unref(); });
  }

  function retryAfterMs(res) {
    const header = res?.headers?.get?.('retry-after');
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, retryAfterMaxMs);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), retryAfterMaxMs);
    return null;
  }

  async function readLimitedBody(res, maxBytes) {
    const declared = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      throw new HttpError(413, 'download_too_large', `Kemono 响应超过上限 ${maxBytes} 字节`);
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) {
        try { await res.body.cancel?.(); } catch { /* ignore */ }
        throw new HttpError(413, 'download_too_large', `Kemono 响应超过上限 ${maxBytes} 字节`);
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async function requestUpstream(url, { kind, timeoutMs: reqTimeoutMs, maxBytes, onProgress, signal }) {
    let currentUrl = url;
    let lastError = null;
    let redirects = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let res;
      try {
        // 统一出站客户端：按全局网络代理设置走代理/直连；不跟随重定向（下方手动处理并限制域）
        res = await limiter.run(() => httpRequest(currentUrl, {
          headers: headersFor(currentUrl, kind),
          timeoutMs: reqTimeoutMs || timeoutMs,
          maxBytes,
          onProgress,
          signal,
        }));
        if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
      } catch (err) {
        if (signal?.aborted || err?.code === 'job_canceled') throw new HttpError(499, 'job_canceled', '任务已取消');
        if (err instanceof HttpError) {
          // 代理错误（proxy_unreachable/proxy_auth_failed/proxy_timeout/proxy_bad_response）与 download_too_large 原样上抛，快速失败不重试
          if (['proxy_unreachable', 'proxy_auth_failed', 'proxy_timeout', 'proxy_bad_response', 'download_too_large'].includes(err.code)) throw err;
          lastError = err;
        } else if (err && (err.httpClient ? err.kind === 'timeout' : (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ETIMEDOUT'))) {
          lastError = new HttpError(504, 'upstream_timeout', `${siteLabel} 请求超时（${reqTimeoutMs || timeoutMs}ms）`);
        } else {
          const reason = err && err.httpClient ? (err.reason || '网络错误') : (err?.code || err?.message || '网络错误');
          lastError = new HttpError(502, 'upstream_unreachable', `无法连接 ${siteLabel} 上游：${reason}`);
        }
        if (attempt < maxRetries) { await sleep(retryBaseMs * 2 ** attempt); continue; }
        throw lastError;
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        redirects += 1;
        if (redirects > 5) throw new HttpError(502, 'upstream_bad_response', 'Kemono 重定向次数过多');
        const location = res.headers.get('location');
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (!location) throw new HttpError(502, 'upstream_bad_response', 'Kemono 返回了无效重定向');
        let next;
        try { next = new URL(location, currentUrl); } catch { throw new HttpError(502, 'upstream_bad_response', 'Kemono 重定向地址无效'); }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new HttpError(502, 'upstream_bad_response', 'Kemono 重定向协议不受支持');
        const h = next.hostname.toLowerCase();
        // 允许同源、旧 Kemono 域（kemono.cr/su/party）以及 Pawchive 域（pawchive.pw 及 n1-n4/img 等子域）重定向；每跳仍走同一代理层。
        const allowed = next.origin === baseOrigin || MEDIA_ROOTS.some((root) => h === root || h.endsWith(`.${root}`));
        if (!allowed) throw new HttpError(502, 'upstream_bad_response', `${siteLabel} 返回了不受信任的跨站重定向`);
        currentUrl = next.href;
        // R60.1：重定向是同一逻辑请求的续跳，不消耗重试次数（maxRetries=0 时也能跟随 n2→n4 302；redirects≤5 防环）
        attempt -= 1;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        const waitHeader = retryAfterMs(res);
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const code = res.status === 429 ? 'rate_limited' : 'upstream_error';
        const msg = res.status === 429 ? `${siteLabel} 限流（429），请降低请求频率/稍后重试` : `${siteLabel} 上游错误（HTTP ${res.status}）`;
        lastError = new HttpError(res.status === 429 ? 429 : 502, code, msg);
        if (attempt < maxRetries) { await sleep(waitHeader !== null ? waitHeader : retryBaseMs * 2 ** attempt); continue; }
        throw lastError;
      }
      if (res.status === 401 || res.status === 403) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (kind === 'image') {
          // 文件主机 403/401（Pawchive 反爬提示要求合理限速+可辨识 UA；旧 Kemono 图片 403 同样映射 upstream_forbidden，不笼统说 Cloudflare）
          throw new HttpError(502, 'upstream_forbidden', `${siteLabel} 文件主机拒绝访问（HTTP ${res.status}）：请使用可辨识应用 UA（KEMONO_APP_USER_AGENT）、保持 ≤1 请求/秒/≤5 并发，或检查代理节点 IP 是否被限制`);
        }
        if (pawchiveMode) {
          throw new HttpError(502, 'upstream_forbidden', `Pawchive 拒绝访问（HTTP ${res.status}）：请检查应用 UA、请求频率或代理出口 IP`);
        }
        // 旧 Kemono 站保持历史错误码（cloudflare_blocked 兼容既有客户端映射；实际也可能是 DDoS-Guard）。
        throw new HttpError(502, 'cloudflare_blocked', `Kemono 拒绝访问（HTTP ${res.status}，可能有 Cloudflare/DDoS-Guard/地区限制）；可配置 KEMONO_COOKIE 或稍后重试`);
      }
      if (res.status === 404 || res.status === 410) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (res.status === 410) throw new HttpError(502, 'upstream_gone', 'Kemono 资源已下线（HTTP 410）');
        throw new HttpError(404, 'upstream_not_found', 'Kemono 资源不存在（HTTP 404）');
      }
      // 真实站点分页结束不是空数组：GET /posts?o=150（>total 145）返回 400 {"error":"Offset 150 is bigger than total count 145."}。
      // 识别为分页末尾（内部码 offset_exceeded；由 fetchWorks 当结束处理，不当作 upstream_error）。
      if (res.status === 400) {
        const text = Buffer.isBuffer(res.buffer) ? res.buffer.toString('utf8').slice(0, 1024) : '';
        let msg = '';
        try {
          const parsed = JSON.parse(text);
          if (isPlainObject(parsed)) {
            if (typeof parsed.error === 'string') msg = parsed.error;
            else if (isPlainObject(parsed.error) && typeof parsed.error.message === 'string') msg = parsed.error.message;
            else if (typeof parsed.message === 'string') msg = parsed.message;
          }
        } catch { msg = text; }
        if (/offset\s+\d+\s+is\s+bigger\s+than\s+total\s+count\s+\d+/i.test(msg)) {
          throw new HttpError(400, 'offset_exceeded', 'Kemono 分页已到末尾（offsets-exceeded）');
        }
      }
      if (res.status < 200 || res.status >= 300) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw new HttpError(502, 'upstream_error', `${siteLabel} 返回意外状态 HTTP ${res.status}`);
      }
      const contentType = String(res.headers.get('content-type') || res.contentType || '');
      return { status: res.status, headers: res.headers, buffer: res.buffer, contentType };
    }
    throw lastError || new HttpError(502, 'upstream_error', 'Kemono 请求失败');
  }

  async function getJson(pathname) {
    const { buffer } = await requestUpstream(`${baseUrl}${pathname}`, { kind: 'json', maxBytes: 16 * 1024 * 1024 });
    let data;
    try { data = JSON.parse(buffer.toString('utf8')); } catch { throw new HttpError(502, 'upstream_bad_response', 'Kemono 返回的不是合法 JSON'); }
    if (isPlainObject(data) && (data.error === true || (typeof data.error === 'string' && data.error.length > 0 && !Array.isArray(data)))) {
      const message = cleanText(data.message || (typeof data.error === 'string' ? data.error : '')) || '未知错误';
      if (/cloudflare|access denied|forbidden/i.test(message)) throw new HttpError(502, 'cloudflare_blocked', `Kemono 拒绝访问：${message.slice(0, 160)}`);
      if (/not found/i.test(message)) throw new HttpError(404, 'upstream_not_found', 'Kemono 资源不存在');
      throw new HttpError(502, 'upstream_bad_response', `Kemono 返回业务错误：${message.slice(0, 160)}`);
    }
    return data;
  }

  function unwrapCreator(raw) {
    if (isPlainObject(raw) && isPlainObject(raw.creator)) return raw.creator;
    if (isPlainObject(raw) && isPlainObject(raw.data) && isPlainObject(raw.data.creator)) return raw.data.creator;
    return raw;
  }

  async function resolveUser(input) {
    const info = normalizeTargetInfo(input);
    const userBase = `/api/v1/${info.service}/user/${encodeURIComponent(info.userId)}`;
    let raw;
    try {
      // 真实站点可用端点是 /profile（200，gzip JSON）；旧 /user/<id> 主端点真实返回 404
      raw = await getJson(`${userBase}/profile`);
    } catch (err) {
      if (err.code !== 'upstream_not_found') throw err;
      // 兼容旧 mock/旧镜像：/profile 404 时回退 /user/<id>；仅当两者都 404 才判定 creator_not_found
      try {
        raw = await getJson(userBase);
      } catch (err2) {
        if (err2.code === 'upstream_not_found') throw new HttpError(404, 'creator_not_found', `未找到该 Kemono 创作者：${info.service}:${info.userId}`);
        throw err2;
      }
    }
    const creator = unwrapCreator(raw);
    if (!isPlainObject(creator)) throw new HttpError(502, 'upstream_bad_response', 'Kemono 创作者资料格式异常');
    const name = cleanText(creator.name) || cleanText(creator.username) || `Kemono 创作者 ${info.userId}`;
    const avatarRaw = cleanText(creator.avatar) || cleanText(creator.icon) || cleanText(creator.profile_picture) || cleanText(creator.profilePicture) || '';
    let avatar = null;
    if (avatarRaw) {
      if (avatarRaw.startsWith('/')) avatar = `${fileBase}${avatarRaw}`;
      else avatar = normalizeUpstreamUrl(avatarRaw, baseUrl);
    }
    return { id: String(creator.id ?? info.userId), name, avatar };
  }

  function fileUrlFor(entry) {
    if (!entry) return null;
    const p = cleanText(entry.path) || '';
    // Pawchive 文件字段带 server（如 https://n2.pawchive.pw）；原图 URL = `${server}/data${path}`（去掉 server 尾斜杠；path 已是 /data/ 开头则不重复 data）。
    const serverRaw = cleanText(entry.server).replace(/\/+$/, '');
    if (serverRaw && /^https?:\/\//i.test(serverRaw)) {
      if (p) {
        if (/^https?:\/\//i.test(p)) {
          const abs = normalizeUpstreamUrl(p, serverRaw);
          if (abs) return abs;
        } else {
          const withSlash = p.startsWith('/') ? p : `/${p}`;
          const rest = withSlash.startsWith('/data/') ? withSlash.slice('/data'.length) : withSlash;
          const abs = normalizeUpstreamUrl(`${serverRaw}/data${rest}`, serverRaw);
          if (abs) return abs;
        }
      }
    }
    if (entry.url) {
      const abs = normalizeUpstreamUrl(entry.url, fileBase);
      if (abs) return abs;
    }
    if (!p) return null;
    if (/^https?:\/\//i.test(p)) return normalizeUpstreamUrl(p, fileBase);
    // R60.1：缺 server/url 的相对路径：Pawchive 模式优先尝试 CDN 回退（真实域默认 n2；mock 显式 env）；旧 Kemono/fileBase 逻辑保持
    if (pawchiveFileCdnFallback && !serverRaw) {
      const withSlash = p.startsWith('/') ? p : `/${p}`;
      const rest = withSlash.startsWith('/data/') ? withSlash.slice('/data'.length) : withSlash;
      const abs = normalizeUpstreamUrl(`${pawchiveFileCdnFallback}/data${rest}`, pawchiveFileCdnFallback);
      if (abs) return abs;
    }
    const cleanBase = fileBase.replace(/\/+$/, '');
    if (p.startsWith('/data/')) return normalizeUpstreamUrl(`${cleanBase}${p}`, fileBase);
    if (p.startsWith('/')) return normalizeUpstreamUrl(`${cleanBase}/data${p}`, fileBase);
    return normalizeUpstreamUrl(`${cleanBase}/data/${p}`, fileBase);
  }

  /** R61.8：deferred 附件的临时链接校验——仅 Pawchive 模式、仅 http(s)、仅 Pawchive 根域（或 mock 配置的同源 base/fileBase/fallback），不允许 userinfo/其他 host。 */
  function validateDeferredTempUrl(raw) {
    if (!pawchiveMode) return null;
    const abs = normalizeUpstreamUrl(raw, baseUrl);
    if (!abs) return null;
    let u; try { u = new URL(abs); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    if (isPawchiveHostname(h)) return u.href;
    // 本地 mock/镜像：仅允许与配置的 base / fileBase / CDN fallback 完全同源（不放宽到其他主机）；真实域仍严格 pawchive 根域。
    const allowedOrigins = new Set([baseOrigin]);
    try { allowedOrigins.add(new URL(fileBase).origin); } catch { /* ignore */ }
    if (pawchiveFileCdnFallback) { try { allowedOrigins.add(new URL(pawchiveFileCdnFallback).origin); } catch { /* ignore */ } }
    return allowedOrigins.has(u.origin) ? u.href : null;
  }
  function parseDeferredExpiry(raw) {
    const text = cleanText(raw);
    if (!text) return { iso: null, at: null, valid: false };
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) return { iso: null, at: null, valid: false };
    return { iso: new Date(ms).toISOString(), at: ms, valid: true };
  }

  function imageExtOfEntry(entry) {
    const ext = extOf(entry.name) || extOf(entry.path);
    return IMAGE_EXT_SET.has(ext) ? ext : '';
  }

  function explicitBool(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (s === 'true' || s === '1') return true;
      if (s === 'false' || s === '0') return false;
    }
    return undefined;
  }

  /** 安全默认：无显式 flags/nsfw 元数据（真实 API 列表常见）→ 按 R-18 锁定；显式 false 才 SFW */
  function computeNsfw(post, flags) {
    const explicit = [
      explicitBool(flags.nsfw), explicitBool(flags.r18), explicitBool(flags.sensitive),
      explicitBool(post.nsfw), explicitBool(post.r18), explicitBool(post.isR18), explicitBool(post.sensitive),
    ].filter((v) => v !== undefined);
    if (explicit.length > 0) return explicit.some(Boolean);
    return assumeNsfw;
  }

  /**
   * 把首个图片 entry 的 path 转为缩略图 CDN URL。
   * path 例：/94/a3/<hash>.png → {thumbBase}/thumbnail/data/94/a3/<hash>.png
   * path 已以 /data/ 开头 → {thumbBase}/thumbnail/data/...（同样结果）
   * 返回 null 表示当前配置不使用缩略图 CDN（自定义 fileBase 且未显式 KEMONO_THUMB_BASE）或 path 不可用。
   */
  function thumbnailUrlForEntryPath(rawPath) {
    if (!thumbCdnEnabled || !thumbBase) return null;
    let p = cleanText(rawPath);
    if (!p) return null;
    if (/^https?:\/\//i.test(p)) {
      try { p = new URL(p).pathname; } catch { return null; }
    }
    p = p.split(/[?#]/)[0];
    if (!p.startsWith('/')) p = `/${p}`;
    const rest = p.startsWith('/data/') ? p.slice('/data'.length) : p;
    if (!rest || !rest.startsWith('/')) return null;
    const cleanBase = thumbBase.replace(/\/+$/, '');
    return normalizeUpstreamUrl(`${cleanBase}/thumbnail/data${rest}`, thumbBase);
  }

  /**
   * 服务端缩略图代理（subscriptions.getThumbnail）在读取缓存时也调用本方法：
   * 旧版本缓存里的 upstreamThumbUrl 可能是原图 .../data/...（kemono.cr → 302 n1 超时），
   * 这里从 pages[0].thumbnailPath 或 pages[0].originalUrl 的 pathname 动态重算缩略图 CDN URL，
   * 升级后无需等缓存 TTL 过期/重新同步即可立即使用 img.kemono.cr 缩略图。
   */
  function thumbnailUrlForWork(work) {
    if (!work || typeof work !== 'object') return (work && work.upstreamThumbUrl) || null;
    const first = Array.isArray(work.pages) && work.pages.length > 0 ? work.pages[0] : null;
    if (first) {
      const fromPath = thumbnailUrlForEntryPath(first.thumbnailPath || '');
      if (fromPath) return fromPath;
      if (first.originalUrl) {
        try {
          const u = new URL(first.originalUrl);
          const fromOrig = thumbnailUrlForEntryPath(u.pathname);
          if (fromOrig) return fromOrig;
        } catch { /* 忽略，回退原 upstreamThumbUrl */ }
      }
    }
    return work.upstreamThumbUrl || null;
  }

  function normalizePost(post, info, authorName = null) {
    if (!isPlainObject(post)) return null;
    const postId = String(post.id ?? '').trim();
    if (!POST_ID_RE.test(postId)) return null;
    const serviceRaw = cleanText(post.service).toLowerCase();
    const service = SERVICE_SET.has(serviceRaw) ? serviceRaw : info.service;
    const userId = String(post.user ?? info.userId);
    const file = parseFileEntry(post.file);
    const attachments = normalizeAttachments(post.attachments);
    const flags = isPlainObject(post.flags) ? post.flags : {};
    const nsfw = computeNsfw(post, flags);
    const title = cleanText(post.title) || `未命名帖子 ${postId}`;
    const published = normalizeDate(post.published ?? post.added ?? post.edited ?? post.created_at ?? post.createdAt);
    // Pawchive/新字段 tags 为真实数组；旧 mock/旧站无 tags 时保持 []（去重、仅字符串、限制长度）。
    const rawTags = Array.isArray(post.tags) ? post.tags : [];
    const tags = [...new Set(rawTags.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))].slice(0, 100);

    /** @type {{page:number,originalUrl:string,regularUrl:null,ext:string,originalName:string,kind:string,thumbnailPath?:string}[]} */
    const pages = [];
    const archives = [];
    const unsupportedArchives = [];
    const seenDirectUrls = new Set();
    const seenDirectNames = new Set();
    const seenArchiveKeys = new Set();
    let firstThumbPath = '';
    let previewOnlyThumbPath = '';
    let previewOnlyCount = 0;
    let ignoredCount = 0;
    let duplicateDirectCount = 0;
    let videoCount = 0;
    let nonImageMain = 0;
    let nonImageAttachments = 0;
    const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi', 'flv', 'blv', 'm4v', 'wmv']);
    const rawExtOfEntry = (entry) => extOf(entry.name) || extOf(entry.path);
    const collectArchive = (entry, kind) => {
      if (!entry) return false;
      const rawExt = rawExtOfEntry(entry);
      const name = cleanText(entry.name) || (entry.path ? path.posix.basename(String(entry.path).split(/[?#]/)[0]) : '') || '';
      if (ARCHIVE_EXT_SET.has(rawExt)) {
        // R61.8：deferred 图包只给 temp_url/temp_expires（无 path/server/url）；校验 Pawchive 域后入 archives（仅服务端缓存持有 originalUrl/tempUrl；公开 DTO 剥离）。
        if (entry.deferred === true) {
          const tempHref = validateDeferredTempUrl(entry.tempUrl);
          if (!tempHref) {
            nonImageAttachments += 1;
            warn('[kemono] 忽略 deferred 图包附件：temp_url 缺失/协议非法/主机不属于允许的 Pawchive 域');
            return true;
          }
          const key = `deferred:${name.toLowerCase()}`;
          if (name && !seenArchiveKeys.has(key)) {
            seenArchiveKeys.add(key);
            const exp = parseDeferredExpiry(entry.tempExpires);
            if (!exp.valid && entry.tempExpires) warn('[kemono] deferred 图包附件 temp_expires 无法解析，按未知过期处理（下载遇 401/403/410 会刷新链接）');
            archives.push({ name: name.slice(0, 240), path: '', server: '', originalUrl: tempHref, kind, deferred: true, tempUrl: tempHref, tempExpires: exp.iso, tempExpiresAt: exp.at });
          }
          return true;
        }
        const url = fileUrlFor(entry);
        const key = url || name.toLowerCase();
        if (name && url && !seenArchiveKeys.has(key)) {
          seenArchiveKeys.add(key);
          archives.push({ name: name.slice(0, 240), path: cleanText(entry.path), server: cleanText(entry.server), originalUrl: url, kind });
        }
        return true;
      }
      if (UNSUPPORTED_ARCHIVE_EXT_SET.has(rawExt)) {
        if (name && !unsupportedArchives.includes(name.slice(0, 240))) unsupportedArchives.push(name.slice(0, 240));
        return true;
      }
      return false;
    };
    const pushEntry = (entry, kind) => {
      if (!entry) return;
      // R60.1：preview_only 仅封面/预览占位，不是可下载完整内容 → 不进 pages/archives；path 可作缩略图 CDN 来源
      if (entry.previewOnly === true) {
        previewOnlyCount += 1;
        ignoredCount += 1;
        if (!previewOnlyThumbPath) previewOnlyThumbPath = cleanText(entry.path) || cleanText(entry.url) || '';
        return;
      }
      // 图包附件（zip/cbz）单独归入 archives；rar/7z 等记录 unsupportedArchives（不假装能解）
      if (collectArchive(entry, kind)) { ignoredCount += 1; return; }
      const ext = imageExtOfEntry(entry);
      const url = fileUrlFor(entry);
      if (!ext || !url) {
        ignoredCount += 1;
        const rawExt = rawExtOfEntry(entry);
        if (VIDEO_EXTS.has(rawExt)) videoCount += 1;
        else if (kind === 'attachment') nonImageAttachments += 1;
        else nonImageMain += 1;
        return;
      }
      const originalName = cleanText(entry.name) || (entry.path ? path.posix.basename(String(entry.path).split(/[?#]/)[0]) : '') || `p${pages.length}.${ext}`;
      // 直出图片去重：file 与 attachments 同 URL/path 或同名（真实 Pawchive：file 与 attachments[0] 同名同图）只保留首次。
      const urlKey = url.toLowerCase();
      const nameKey = originalName.toLowerCase();
      if (seenDirectUrls.has(urlKey) || seenDirectNames.has(nameKey)) {
        duplicateDirectCount += 1;
        ignoredCount += 1;
        return;
      }
      seenDirectUrls.add(urlKey);
      seenDirectNames.add(nameKey);
      const pageIndex = pages.length;
      const pageObj = { page: pageIndex, originalUrl: url, regularUrl: null, ext: ext === 'jpeg' ? 'jpg' : ext, originalName: originalName.slice(0, 240), kind };
      if (pageIndex === 0) {
        // 首个可播放图片 entry 的 path 用于缩略图 CDN；originalUrl 仍保持原图 URL（保存/下载原始质量不变）
        firstThumbPath = cleanText(entry.path) || cleanText(entry.url) || '';
        pageObj.thumbnailPath = firstThumbPath;
      }
      pages.push(pageObj);
    };
    // 主 file 优先；随后 attachments 按原顺序；非图片忽略；zip/cbz 归档单列
    if (file) pushEntry(file, 'file');
    for (const att of attachments) pushEntry(att, 'attachment');
    // R60.1：缩略图优先使用 preview_only 封面 path（真实 175609497：img.pawchive.pw/thumbnail/data/42/72/... 可用；直出原图 404 不影响缩略图）
    // 同时覆盖 pages[0].thumbnailPath，保证 getThumbnail 内 thumbnailUrlForWork()（优先取 pages[0].thumbnailPath）也走同一 preview_only CDN 来源。
    const thumbPathForWork = previewOnlyThumbPath || firstThumbPath;
    if (pages.length > 0 && thumbPathForWork) pages[0].thumbnailPath = thumbPathForWork;
    // 仅有 zip/cbz 图包（无直出图）也视为可保存作品：保存时提取图包内图片；rar/7z 仍不支持。
    const supported = pages.length > 0 || archives.length > 0;
    const author = cleanText(authorName) || cleanText(post.userName) || cleanText(post.username) || cleanText(post.author) || null;
    return {
      id: `kemono:${service}:${postId}`,
      source: 'kemono',
      sourceId: postId,
      postId,
      service,
      userId,
      title,
      author,
      authorId: userId,
      sourceUrl: `${sourceSite}/${service}/user/${encodeURIComponent(userId)}/post/${encodeURIComponent(postId)}`,
      // 缩略图独立 CDN（真实 img.kemono.cr/thumbnail/data/...）；pages[0].originalUrl 仍为原图 URL。
      // 自定义 fileBase 且未显式 THUMB_BASE 时回退原图 URL（旧 mock/镜像兼容）。
      upstreamThumbUrl: (thumbnailUrlForEntryPath(thumbPathForWork) || (pages.length > 0 ? pages[0].originalUrl : null)),
      thumbnail: null,
      pageCount: pages.length,
      pages,
      pagesComplete: supported,
      // R58：zip/cbz 图包（原始 URL 仅服务端缓存内部使用；_publicWork 剥离 archives / upstreamThumbUrl，只暴露 hasArchives/archiveCount/archiveNames 等安全字段）
      archives,
      unsupportedArchives,
      hasArchives: archives.length > 0,
      archiveCount: archives.length,
      archiveIncluded: false,
      archivesIncluded: [],
      duplicateDirectCount,
      tags,
      xRestrict: nsfw ? 1 : 0,
      r18: nsfw,
      isR18: nsfw,
      workType: 'post',
      createTime: published,
      published,
      width: null,
      height: null,
      supported,
      unsupportedReason: supported ? null : (previewOnlyCount > 0 ? 'preview_only' : videoCount > 0 ? 'video_only' : nonImageAttachments > 0 ? 'unsupported_attachment' : unsupportedArchives.length > 0 ? 'unsupported_archive' : 'non_image_only'),
      ignoredMediaCount: ignoredCount,
      ignoredVideoCount: videoCount,
      liked: false,
      saved: false,
      savedAt: null,
      savedWorkId: null,
    };
  }

  function extractPostsArray(data) {
    if (Array.isArray(data)) return data;
    if (isPlainObject(data) && Array.isArray(data.posts)) return data.posts;
    if (isPlainObject(data) && Array.isArray(data.results)) return data.results;
    return null;
  }

  // `o` 为 '' 表示 o=（空）探测；offset 数字走官方分页 o=0,50,100...
  async function fetchPostsPage(info, offsetParam) {
    const qs = new URLSearchParams();
    qs.set('o', offsetParam === '' ? '' : String(offsetParam));
    const data = await getJson(`/api/v1/${info.service}/user/${encodeURIComponent(info.userId)}/posts?${qs.toString()}`);
    const list = extractPostsArray(data);
    if (!list) throw new HttpError(502, 'upstream_bad_response', 'Kemono 帖子列表格式异常（应为数组）');
    return list;
  }

  /**
   * 拉取创作者帖子并规范化为作品列表（每个帖子一件作品）。
   * @param {any} targetInput 对象或字符串
   * @returns {Promise<{works:any[], totalIds:number, truncated:boolean, skipped:{id:string,code:string}[]}>}
   */
  async function fetchWorks(targetInput) {
    const info = normalizeTargetInfo(targetInput);
    const seen = new Map();
    const skipped = [];
    let probeError = null;
    // 1) 探测 o=（空）：可能包含 o=0 漏掉的最新帖子；失败不致命（例如上游不接受空 o）
    try {
      const probe = await fetchPostsPage(info, '');
      for (const post of probe) {
        const work = normalizePost(post, info);
        if (work) seen.set(work.sourceId, work); else skipped.push({ id: String(post?.id ?? ''), code: 'invalid_post' });
        if (seen.size >= maxWorks) break;
      }
    } catch (err) {
      // o=（空）探测也可能返回上游 offsets-exceeded 400（无/极少帖子）：当作空页/结束，不致命、不抛错。
      if (err.code === 'offset_exceeded') {
        probeError = null;
      } else {
        // 认证/限流/超时等致命错误直接上抛；404 表示创作者不存在；业务性 4xx 才忽略探测
        if (['creator_not_found', 'rate_limited', 'upstream_timeout', 'upstream_error', 'cloudflare_blocked', 'upstream_unreachable', 'upstream_bad_response', 'upstream_forbidden'].includes(err.code)) throw err;
        if (err.code === 'upstream_not_found') throw new HttpError(404, 'creator_not_found', `未找到该 Kemono 创作者：${info.service}:${info.userId}`);
        probeError = err;
      }
    }
    // 2) 官方分页 o=0,50,100...（固定步长，短页不提前停；直到空页/上限）
    // R61.13：在既有 PoliteLimiter（requestUpstream 内，不降 minInterval/不绕过 limiter）之上做有界并发预取：
    // 每个窗口最多 maxConcurrency 个分页请求同时在途；结果仍按 offset 升序合并，空页/offset_exceeded 视为结束，
    // 该结束位置之后的同窗口结果（含错误/作品）忽略，保持原排序、去重、maxWorks 截断与错误语义。
    const batch = 50;
    const maxIterations = Math.ceil(maxWorks / batch) + 3;
    const pageWindow = Math.max(1, Math.min(maxConcurrency, maxIterations));
    let pageEnded = false;
    for (let baseIteration = 0; baseIteration < maxIterations && seen.size < maxWorks && !pageEnded; baseIteration += pageWindow) {
      const iterations = [];
      for (let j = 0; j < pageWindow && baseIteration + j < maxIterations; j += 1) iterations.push(baseIteration + j);
      // 窗口内并发请求，逐页捕获结果（Promise.all 任一同步/异步抛错都转为数据，避免未观察的拒绝）
      const results = await Promise.all(iterations.map(async (iteration) => {
        try {
          return { page: await fetchPostsPage(info, iteration * batch) };
        } catch (err) {
          return { err };
        }
      }));
      for (const result of results) {
        if (pageEnded || seen.size >= maxWorks) break;
        if (result.err) {
          const err = result.err;
          // 真实 API 在 offset 超过 total count 时返回 HTTP 400 + {"error":"Offset N is bigger than total count M."}：
          // 识别为分页正常结束（不是 upstream_error），保留前面已收集的全部帖子。
          if (err.code === 'offset_exceeded') { pageEnded = true; break; }
          if (err.code === 'upstream_not_found') throw new HttpError(404, 'creator_not_found', `未找到该 Kemono 创作者：${info.service}:${info.userId}`);
          throw err;
        }
        const page = Array.isArray(result.page) ? result.page : [];
        if (page.length === 0) { pageEnded = true; break; }
        for (const post of page) {
          const work = normalizePost(post, info);
          if (!work) { skipped.push({ id: String(post?.id ?? ''), code: 'invalid_post' }); continue; }
          if (!seen.has(work.sourceId)) seen.set(work.sourceId, work);
          if (seen.size >= maxWorks) break;
        }
      }
    }
    if (seen.size === 0 && probeError) throw probeError;
    const works = [...seen.values()].sort((a, b) => {
      const ta = a.createTime ? Date.parse(a.createTime) : 0;
      const tb = b.createTime ? Date.parse(b.createTime) : 0;
      if (tb !== ta) return tb - ta;
      return String(b.sourceId).localeCompare(String(a.sourceId));
    });
    return { works, totalIds: works.length, truncated: seen.size >= maxWorks, skipped };
  }

  async function fetchPost(targetInput, postId, { author = null } = {}) {
    const info = normalizeTargetInfo(targetInput);
    if (!POST_ID_RE.test(String(postId ?? ''))) throw badRequest('invalid_work_id', '非法 Kemono/Pawchive 帖子 id');
    const cleanPostId = String(postId);
    // Pawchive 官方 schema 的完整详情路径带 creator_id：/api/v1/<service>/user/<creatorId>/post/<postId>。
    // 旧站点/mock 可能只实现旧 /api/v1/<service>/post/<postId>（或返回 stub）；顺序尝试：
    //   新详情路径 → 旧详情路径 → 从创作者 posts 列表分页查找并规范化（stub/不可用详情兼容）。
    const detailPaths = [
      `/api/v1/${info.service}/user/${encodeURIComponent(info.userId)}/post/${encodeURIComponent(cleanPostId)}`,
      `/api/v1/${info.service}/post/${encodeURIComponent(cleanPostId)}`,
    ];
    for (const detailPath of detailPaths) {
      let raw;
      try {
        raw = await getJson(detailPath);
      } catch (err) {
        // 该详情端点不存在/404：尝试下一个回退路径；网络/代理/限流/坏响应等错误照常上抛。
        if (err.code === 'upstream_not_found') continue;
        throw err;
      }
      let post = raw;
      if (isPlainObject(raw) && isPlainObject(raw.post)) post = raw.post;
      else if (isPlainObject(raw) && isPlainObject(raw.data) && isPlainObject(raw.data.post)) post = raw.data.post;
      const work = normalizePost(post, info, author);
      if (work) return work;
      // 无效帖体（例如旧站 stub {service,artist_id,post_id}）→ 继续尝试回退路径
    }
    // 最终回退：从该创作者 posts 列表（o= 探测 + o=0,50,100... 分页，旧站 offsets-exceeded / 新站 [] 结束）查找 postId。
    const listed = await fetchWorks(info);
    const found = listed.works.find((item) => String(item.sourceId) === cleanPostId);
    if (!found) throw new HttpError(404, 'work_not_found', `${siteLabel} 帖子不存在或已删除：${cleanPostId}`);
    return { ...found, author: found.author || author || null };
  }

  async function downloadBinary(rawUrl, { maxBytes, timeoutMs: reqTimeoutMs, onProgress, signal } = {}) {
    let url;
    try { url = new URL(String(rawUrl || '')); } catch { throw new HttpError(400, 'invalid_url', '图片 URL 不合法'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'invalid_url', '图片 URL 只支持 http/https');
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new TypeError('downloadBinary 需要 maxBytes');
    const { buffer, contentType, headers } = await requestUpstream(url.href, { kind: 'image', timeoutMs: reqTimeoutMs || imageTimeoutMs, maxBytes, onProgress, signal });
    const declared = Number(headers?.get?.('content-length'));
    return { buffer, contentType, contentLength: Number.isFinite(declared) && declared >= 0 ? declared : null };
  }

  /**
   * R61.9：图包流式下载到临时 .part（Range 断点续传、上限/取消/预检回调），不整包缓冲。
   * 重定向仍只允许同源 / Kemono 旧域 / Pawchive 媒体域；401/403/410/404 映射为 upstream_* 供 subscriptions 刷新 deferred 链接。
   */
  async function downloadArchiveToFile(rawUrl, { filePath, maxBytes, timeoutMs: reqTimeoutMs, onProgress, onMetadata, signal } = {}) {
    let url;
    try { url = new URL(String(rawUrl || '')); } catch { throw new HttpError(400, 'invalid_url', '图包 URL 不合法'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'invalid_url', '图包 URL 只支持 http/https');
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new TypeError('downloadArchiveToFile 需要 maxBytes');
    if (typeof filePath !== 'string' || !filePath) throw new TypeError('downloadArchiveToFile 需要 filePath');
    return downloadToFile(url.href, {
      filePath,
      maxBytes,
      timeoutMs: reqTimeoutMs || imageTimeoutMs,
      signal,
      onProgress,
      onMetadata,
      getHeaders: (nextUrl) => headersFor(nextUrl, 'image'),
      validateRedirect: (nextUrl) => {
        try {
          const next = new URL(nextUrl);
          if (next.protocol !== 'http:' && next.protocol !== 'https:') return false;
          const h = next.hostname.toLowerCase();
          return next.origin === baseOrigin || MEDIA_ROOTS.some((root) => h === root || h.endsWith(`.${root}`));
        } catch { return false; }
      },
    });
  }

  const SERVICE_LABELS = { patreon: 'Patreon', fanbox: 'Fanbox', fantia: 'Fantia', gumroad: 'Gumroad', subscribestar: 'SubscribeStar', discord: 'Discord', dlsite: 'DLsite', boosty: 'Boosty', afdian: 'Afdian' };

  const adapter = {
    id: 'kemono',
    name: 'Kemono',
    displayName: 'Kemono',
    site: pawchiveMode ? 'pawchive' : 'kemono',
    rateLimit: { minIntervalMs, maxConcurrency, pawchiveMode },
    timeouts: { apiMs: timeoutMs, imageMs: imageTimeoutMs },
    description: 'Kemono/Pawchive 创作者订阅（默认上游 Pawchive；兼容旧 Kemono；按 service+用户 ID；每帖一件作品；仅图片/动图页）',
    capabilities: ['subscribe', 'browse', 'like', 'thumbnail'],
    services: [...KEMONO_SERVICES],
    authRequired: false,
    available: true,
    limits: { envPrefix: 'KEMONO', cacheTtlMs: 600000, maxPages: 2000, maxPageBytes: 50 * 1024 * 1024, maxThumbBytes: 15 * 1024 * 1024, maxArchiveBytes: 2 * 1024 * 1024 * 1024, maxArchiveEntries: 2000, maxArchiveUncompressedBytes: 2 * 1024 * 1024 * 1024, archiveTimeoutMs: 30 * 60 * 1000, archiveDiskReserveBytes: 64 * 1024 * 1024 },
    baseUrl,
    fileBase,
    maxWorks,
    parseTarget: parseKemonoTarget,
    resolveUser,
    resolveCreator: resolveUser,
    fetchWorks,
    fetchPost,
    fetchWorkDetail: (targetInput, sourceId, opts) => fetchPost(targetInput, sourceId, opts),
    thumbnailUrlForWork,
    thumbBase: thumbBase || null,
    creatorFallbackName: (targetInput) => {
      const info = normalizeTargetInfo(targetInput);
      return `Kemono 创作者 ${info.service}:${info.userId}`;
    },
    serviceDisplayName: (service) => SERVICE_LABELS[String(service || '').toLowerCase()] || String(service || ''),
    fetchUserWorks: async (targetInput) => (await fetchWorks(targetInput)).works,
    workIdFor: (targetInput, sourceId) => {
      const info = normalizeTargetInfo(targetInput);
      return `kemono:${info.service}:${sourceId}`;
    },
    workDirFor: (targetInput, sourceId) => {
      const info = normalizeTargetInfo(targetInput);
      if (!POST_ID_RE.test(String(sourceId ?? ''))) throw badRequest('invalid_work_id', '非法 Kemono 帖子 id');
      return `kemono_${info.service}_${sourceId}`;
    },
    sourceUrlFor: (targetInput, sourceId) => {
      const info = normalizeTargetInfo(targetInput);
      return `${sourceSite}/${info.service}/user/${encodeURIComponent(info.userId)}/post/${encodeURIComponent(String(sourceId))}`;
    },
    isValidSourceId: (value) => POST_ID_RE.test(String(value ?? '')),
    authConfigured: () => Boolean(cookie),
    status: () => ({ available: true, authConfigured: Boolean(cookie), services: [...KEMONO_SERVICES], site: pawchiveMode ? 'pawchive' : 'kemono' }),
    downloadBinary,
    downloadArchiveToFile,
  };
  // SourceAdapter 契约别名（registry.mjs 文档中的正式名称；旧名称保留兼容）
  adapter.listWorks = adapter.fetchWorks;
  adapter.getWorkDetail = adapter.fetchWorkDetail;
  adapter.downloadAsset = adapter.downloadBinary;
  adapter.downloadArchiveToFile = downloadArchiveToFile;
  return adapter;
}
