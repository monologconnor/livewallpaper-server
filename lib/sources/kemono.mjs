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
import { httpRequest } from '../http-client.mjs';

const DEFAULT_BASE = 'https://kemono.cr';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Kemono 支持的 service 白名单（MVP 至少 patreon；其余按站点常见路径放行） */
export const KEMONO_SERVICES = Object.freeze(['patreon', 'fanbox', 'fantia', 'gumroad', 'subscribestar', 'discord', 'dlsite', 'boosty', 'afdian']);
const SERVICE_SET = new Set(KEMONO_SERVICES);
const SERVICE_RE = /^[a-z0-9_-]{1,32}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POST_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const IMAGE_EXT_SET = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'jfif']);
const HOSTS = new Set(['kemono.cr', 'www.kemono.cr', 'kemono.su', 'www.kemono.su', 'kemono.party', 'www.kemono.party']);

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
  if (/^(?:www\.)?kemono\.(?:cr|su|party)\//i.test(candidate)) candidate = `https://${candidate}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw badRequest('invalid_target', 'Kemono 目标应为创作者主页链接（https://kemono.cr/<service>/user/<userId>）或 service:userId');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest('invalid_target', 'Kemono 链接只支持 http/https');
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) throw badRequest('invalid_target', '只支持 kemono.cr（或 kemono.su / kemono.party）的创作者主页链接');
  if (/^\/[A-Za-z0-9_-]+\/user\/[^/]+\/post\/[^/]+\/?$/.test(url.pathname)) {
    throw badRequest('invalid_post_url', '这是帖子链接；请填写 Kemono 创作者主页链接（/<service>/user/<userId>）或 service:userId，而不是帖子链接');
  }
  const match = /^\/([A-Za-z0-9_-]+)\/user\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname);
  if (!match) throw badRequest('invalid_target', 'Kemono 创作者主页链接应形如 https://kemono.cr/patreon/user/146566587');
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
  const name = cleanText(obj.name) || (filePath ? path.posix.basename(filePath.split(/[?#]/)[0]) : '');
  if (!filePath && !name) return null;
  return { name, path: filePath, url: cleanText(obj.url) };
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
  // 缩略图独立 CDN：真实网页端为 https://img.kemono.cr/thumbnail/data/<path>（原图 n*.kemono.cr 另议）。
  // 规则：显式 KEMONO_THUMB_BASE 有效时总是使用缩略图模板（mock/镜像用）；否则仅当 fileBase 主机是真实 Kemono 域
  // （kemono.cr/su/party 及子域）时用默认 https://img.kemono.cr；若 KEMONO_FILE_BASE 自定义为 mock/镜像则沿用原图 URL（兼容旧测试/旧镜像）。
  // 真实缩略图可能实际是 JPEG magic 而 URL 后缀 .png，/thumbs 仍按 magic 嗅探真实类型。
  const thumbBaseRaw = cleanText(env.KEMONO_THUMB_BASE);
  const explicitThumbBase = thumbBaseRaw ? safeBaseUrl(thumbBaseRaw, '') : '';
  let fileBaseHost = '';
  try { fileBaseHost = new URL(fileBase).hostname.toLowerCase(); } catch { /* fileBase 已由 safeBaseUrl 校验 */ }
  const isRealKemonoHost = ['kemono.cr', 'kemono.su', 'kemono.party'].some((root) => fileBaseHost === root || fileBaseHost.endsWith(`.${root}`));
  const thumbBase = explicitThumbBase || (isRealKemonoHost ? 'https://img.kemono.cr' : '');
  const thumbCdnEnabled = Boolean(thumbBase) && (!thumbBaseRaw || Boolean(explicitThumbBase));
  if (thumbBaseRaw && !explicitThumbBase) warn('[kemono] KEMONO_THUMB_BASE 无效，缩略图将回退原图 URL');
  const baseOrigin = new URL(baseUrl).origin;
  const timeoutMs = envInt(env, 'KEMONO_TIMEOUT_MS', 15000, 100, 120000);
  const imageTimeoutMs = envInt(env, 'KEMONO_IMAGE_TIMEOUT_MS', 30000, 100, 300000);
  const maxRetries = envInt(env, 'KEMONO_MAX_RETRIES', 2, 0, 5);
  const retryBaseMs = envInt(env, 'KEMONO_RETRY_BASE_MS', 400, 0, 10000);
  const retryAfterMaxMs = envInt(env, 'KEMONO_RETRY_AFTER_MAX_MS', 5000, 0, 60000);
  const maxConcurrency = envInt(env, 'KEMONO_MAX_CONCURRENCY', 2, 1, 8);
  const minIntervalMs = envInt(env, 'KEMONO_MIN_INTERVAL_MS', 150, 0, 10000);
  const maxWorks = envInt(env, 'KEMONO_MAX_POSTS', 500, 1, 5000);
  // 真实 Kemono posts 列表没有 flags/nsfw 字段：缺省按 R-18 锁定（安全默认），显式 flags.nsfw:false 视为 SFW；KEMONO_ASSUME_NSFW=0 可关默认锁定
  const assumeNsfw = !['0', 'false', 'no', 'off'].includes(cleanText(env.KEMONO_ASSUME_NSFW).toLowerCase());
  const limiter = new PoliteLimiter({ maxConcurrent: maxConcurrency, minIntervalMs });

  const userAgent = cleanText(env.KEMONO_USER_AGENT) || cleanText(env.KEMONO_UA) || DEFAULT_UA;
  const cookie = cleanText(env.KEMONO_COOKIE);

  function shouldSendCookie(targetUrl) {
    try {
      const url = new URL(targetUrl);
      if (url.origin === baseOrigin) return true;
      const host = url.hostname.toLowerCase();
      return ['kemono.cr', 'kemono.su', 'kemono.party'].some((root) => host === root || host.endsWith(`.${root}`));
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
    else h.Accept = 'text/css'; // 真实 Kemono/DDoS-Guard 要求 API 请求 Accept: text/css（返回内容仍是 JSON；application/json 会被 403）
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

  async function requestUpstream(url, { kind, timeoutMs: reqTimeoutMs, maxBytes }) {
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
        }));
      } catch (err) {
        if (err instanceof HttpError) {
          // 代理错误（proxy_unreachable/proxy_auth_failed/proxy_timeout/proxy_bad_response）与 download_too_large 原样上抛，快速失败不重试
          if (['proxy_unreachable', 'proxy_auth_failed', 'proxy_timeout', 'proxy_bad_response', 'download_too_large'].includes(err.code)) throw err;
          lastError = err;
        } else if (err && (err.httpClient ? err.kind === 'timeout' : (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ETIMEDOUT'))) {
          lastError = new HttpError(504, 'upstream_timeout', `Kemono 请求超时（${reqTimeoutMs || timeoutMs}ms）`);
        } else {
          const reason = err && err.httpClient ? (err.reason || '网络错误') : (err?.code || err?.message || '网络错误');
          lastError = new HttpError(502, 'upstream_unreachable', `无法连接 Kemono 上游：${reason}`);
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
        const allowed = next.origin === baseOrigin || ['kemono.cr', 'kemono.su', 'kemono.party'].some((root) => h === root || h.endsWith(`.${root}`));
        if (!allowed) throw new HttpError(502, 'upstream_bad_response', 'Kemono 返回了不受信任的跨站重定向');
        currentUrl = next.href;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        const waitHeader = retryAfterMs(res);
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const code = res.status === 429 ? 'rate_limited' : 'upstream_error';
        const msg = res.status === 429 ? 'Kemono 限流（429），请稍后重试' : `Kemono 上游错误（HTTP ${res.status}）`;
        lastError = new HttpError(res.status === 429 ? 429 : 502, code, msg);
        if (attempt < maxRetries) { await sleep(waitHeader !== null ? waitHeader : retryBaseMs * 2 ** attempt); continue; }
        throw lastError;
      }
      if (res.status === 401 || res.status === 403) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw new HttpError(502, 'cloudflare_blocked', `Kemono 拒绝访问（HTTP ${res.status}，可能有 Cloudflare/地区限制）；可配置 KEMONO_COOKIE 或稍后重试`);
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
        throw new HttpError(502, 'upstream_error', `Kemono 返回意外状态 HTTP ${res.status}`);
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
    if (entry.url) {
      const abs = normalizeUpstreamUrl(entry.url, fileBase);
      if (abs) return abs;
    }
    const p = entry.path || '';
    if (!p) return null;
    if (/^https?:\/\//i.test(p)) return normalizeUpstreamUrl(p, fileBase);
    const cleanBase = fileBase.replace(/\/+$/, '');
    if (p.startsWith('/data/')) return normalizeUpstreamUrl(`${cleanBase}${p}`, fileBase);
    if (p.startsWith('/')) return normalizeUpstreamUrl(`${cleanBase}/data${p}`, fileBase);
    return normalizeUpstreamUrl(`${cleanBase}/data/${p}`, fileBase);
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

    /** @type {{page:number,originalUrl:string,regularUrl:null,ext:string,originalName:string,kind:string,thumbnailPath?:string}[]} */
    const pages = [];
    let firstThumbPath = '';
    let ignoredCount = 0;
    let videoCount = 0;
    let nonImageMain = 0;
    let nonImageAttachments = 0;
    const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi', 'flv', 'blv', 'm4v', 'wmv']);
    const pushEntry = (entry, kind) => {
      if (!entry) return;
      const ext = imageExtOfEntry(entry);
      const url = fileUrlFor(entry);
      if (!ext || !url) {
        ignoredCount += 1;
        const rawExt = extOf(entry.name) || extOf(entry.path);
        if (VIDEO_EXTS.has(rawExt)) videoCount += 1;
        else if (kind === 'attachment') nonImageAttachments += 1;
        else nonImageMain += 1;
        return;
      }
      const originalName = cleanText(entry.name) || (entry.path ? path.posix.basename(String(entry.path).split(/[?#]/)[0]) : '') || `p${pages.length}.${ext}`;
      const pageIndex = pages.length;
      const pageObj = { page: pageIndex, originalUrl: url, regularUrl: null, ext: ext === 'jpeg' ? 'jpg' : ext, originalName: originalName.slice(0, 240), kind };
      if (pageIndex === 0) {
        // 首个可播放图片 entry 的 path 用于缩略图 CDN；originalUrl 仍保持原图 URL（保存/下载原始质量不变）
        firstThumbPath = cleanText(entry.path) || cleanText(entry.url) || '';
        pageObj.thumbnailPath = firstThumbPath;
      }
      pages.push(pageObj);
    };
    // 主 file 优先；随后 attachments 按原顺序；非图片忽略
    if (file) pushEntry(file, 'file');
    for (const att of attachments) pushEntry(att, 'attachment');
    const supported = pages.length > 0;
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
      sourceUrl: `https://kemono.cr/${service}/user/${encodeURIComponent(userId)}/post/${encodeURIComponent(postId)}`,
      // 缩略图独立 CDN（真实 img.kemono.cr/thumbnail/data/...）；pages[0].originalUrl 仍为原图 URL。
      // 自定义 fileBase 且未显式 THUMB_BASE 时回退原图 URL（旧 mock/镜像兼容）。
      upstreamThumbUrl: supported ? (thumbnailUrlForEntryPath(firstThumbPath) || pages[0].originalUrl) : null,
      thumbnail: null,
      pageCount: pages.length,
      pages,
      pagesComplete: supported,
      tags: [],
      xRestrict: nsfw ? 1 : 0,
      r18: nsfw,
      isR18: nsfw,
      workType: 'post',
      createTime: published,
      published,
      width: null,
      height: null,
      supported,
      unsupportedReason: supported ? null : (videoCount > 0 ? 'video_only' : nonImageAttachments > 0 ? 'unsupported_attachment' : 'non_image_only'),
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
    const batch = 50;
    const maxIterations = Math.ceil(maxWorks / batch) + 3;
    for (let iteration = 0; iteration < maxIterations && seen.size < maxWorks; iteration += 1) {
      const offset = iteration * batch;
      let page;
      try {
        page = await fetchPostsPage(info, offset);
      } catch (err) {
        // 真实 API 在 offset 超过 total count 时返回 HTTP 400 + {"error":"Offset N is bigger than total count M."}：
        // 识别为分页正常结束（不是 upstream_error），保留前面已收集的全部帖子。
        if (err.code === 'offset_exceeded') break;
        if (err.code === 'upstream_not_found') throw new HttpError(404, 'creator_not_found', `未找到该 Kemono 创作者：${info.service}:${info.userId}`);
        throw err;
      }
      if (page.length === 0) break;
      for (const post of page) {
        const work = normalizePost(post, info);
        if (!work) { skipped.push({ id: String(post?.id ?? ''), code: 'invalid_post' }); continue; }
        if (!seen.has(work.sourceId)) seen.set(work.sourceId, work);
        if (seen.size >= maxWorks) break;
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
    if (!POST_ID_RE.test(String(postId ?? ''))) throw badRequest('invalid_work_id', '非法 Kemono 帖子 id');
    let raw;
    try {
      raw = await getJson(`/api/v1/${info.service}/post/${encodeURIComponent(postId)}`);
    } catch (err) {
      if (err.code === 'upstream_not_found') throw new HttpError(404, 'work_not_found', `Kemono 帖子不存在或已删除：${postId}`);
      throw err;
    }
    let post = raw;
    if (isPlainObject(raw) && isPlainObject(raw.post)) post = raw.post;
    else if (isPlainObject(raw) && isPlainObject(raw.data) && isPlainObject(raw.data.post)) post = raw.data.post;
    const work = normalizePost(post, info, author);
    if (work) return work;
    // 真实站点 detail 端点只返回 stub（{service,artist_id,post_id}，无 id/title/file）；改为从创作者 posts 列表分页查找并规范化。
    // 页数上限/分页稳健性与作品列表一致；找不到才返回 404 work_not_found。
    const listed = await fetchWorks(info);
    const found = listed.works.find((item) => String(item.sourceId) === String(postId));
    if (!found) throw new HttpError(404, 'work_not_found', `Kemono 帖子不存在或已删除：${postId}`);
    return { ...found, author: found.author || author || null };
  }

  async function downloadBinary(rawUrl, { maxBytes, timeoutMs: reqTimeoutMs } = {}) {
    let url;
    try { url = new URL(String(rawUrl || '')); } catch { throw new HttpError(400, 'invalid_url', '图片 URL 不合法'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'invalid_url', '图片 URL 只支持 http/https');
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new TypeError('downloadBinary 需要 maxBytes');
    const { buffer, contentType } = await requestUpstream(url.href, { kind: 'image', timeoutMs: reqTimeoutMs || imageTimeoutMs, maxBytes });
    return { buffer, contentType };
  }

  const SERVICE_LABELS = { patreon: 'Patreon', fanbox: 'Fanbox', fantia: 'Fantia', gumroad: 'Gumroad', subscribestar: 'SubscribeStar', discord: 'Discord', dlsite: 'DLsite', boosty: 'Boosty', afdian: 'Afdian' };

  const adapter = {
    id: 'kemono',
    name: 'Kemono',
    displayName: 'Kemono',
    description: 'Kemono 创作者订阅（按 service+用户 ID；每帖一件作品；仅图片/动图页；可选 KEMONO_COOKIE）',
    capabilities: ['subscribe', 'browse', 'like', 'thumbnail'],
    services: [...KEMONO_SERVICES],
    authRequired: false,
    available: true,
    limits: { envPrefix: 'KEMONO', cacheTtlMs: 600000, maxPages: 100, maxPageBytes: 50 * 1024 * 1024, maxThumbBytes: 15 * 1024 * 1024 },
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
      return `https://kemono.cr/${info.service}/user/${encodeURIComponent(info.userId)}/post/${encodeURIComponent(String(sourceId))}`;
    },
    isValidSourceId: (value) => POST_ID_RE.test(String(value ?? '')),
    authConfigured: () => Boolean(cookie),
    status: () => ({ available: true, authConfigured: Boolean(cookie), services: [...KEMONO_SERVICES] }),
    downloadBinary,
  };
  // SourceAdapter 契约别名（registry.mjs 文档中的正式名称；旧名称保留兼容）
  adapter.listWorks = adapter.fetchWorks;
  adapter.getWorkDetail = adapter.fetchWorkDetail;
  adapter.downloadAsset = adapter.downloadBinary;
  return adapter;
}
