// Pixiv 用户订阅源适配器（MVP）。
//
// 只用 node:* 内置能力（统一 http-client.mjs：http/https/tls/net），零 npm 依赖；只读上游公开 AJAX 接口：
//   GET {PIXIV_BASE_URL}/ajax/user/<userId>?full=1&lang=zh          用户资料
//   GET {PIXIV_BASE_URL}/ajax/user/<userId>/profile/all?lang=zh     该用户全部插画/漫画 ID
//   GET {PIXIV_BASE_URL}/ajax/illust/<illustId>?lang=zh             作品详情（标题/作者/页数/R-18/类型）
//   GET {PIXIV_BASE_URL}/ajax/illust/<illustId>/pages?lang=zh       每页原图/常规图 URL
//
// 约定与安全：
//   - 不发送任何真实请求到 Pixiv 的测试只需把 PIXIV_BASE_URL 指向本地 mock；默认 https://www.pixiv.net；
//   - 可选登录凭据：环境变量 PIXIV_COOKIE，或文件 PIXIV_CREDENTIALS_FILE / DATA_DIR/pixiv-credentials.json
//     （JSON：{ "cookie": "PHPSESSID=..." }；建议 chmod 600）。凭据只存内存，不写 profile JSON、不进日志/响应；
//   - 请求带正常浏览器 UA / Referer / Accept；超时、有限重试 + 指数退避（含 429 / Retry-After）、
//     进程内并发上限与最小请求间隔（礼貌抓取，避免把 NAS 出口打爆）；
//   - 图片下载校验大小上限与 magic 字节（见 subscriptions.mjs），本模块只负责取回 buffer；
//   - 错误统一为 HttpError（上游失败不崩溃进程）：auth_required / rate_limited / upstream_timeout /
//     upstream_error / upstream_not_found / upstream_forbidden / upstream_gone / upstream_bad_response /
//     download_too_large；错误消息不包含 Cookie 或请求头。

import fs from 'node:fs';
import path from 'node:path';
import { HttpError, badRequest } from '../errors.mjs';
import { httpRequest } from '../http-client.mjs';

const DEFAULT_BASE = 'https://www.pixiv.net';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const USER_ID_RE = /^\d{1,20}$/;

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

function stripZeros(id) {
  return id.replace(/^0+(?=\d)/, '');
}

/**
 * 解析 Pixiv 用户目标：纯数字用户 ID，或 `https://www.pixiv.net/users/<id>`（可带 /illustrations、/manga、/artworks、尾部斜杠/query）。
 * 不支持按用户名解析（Pixiv 需额外搜索接口），非法输入抛 400 invalid_target。
 * @param {any} input
 * @returns {{userId:string}}
 */
export function parsePixivTarget(input) {
  const raw = typeof input === 'number' && Number.isInteger(input) && input > 0
    ? String(input)
    : typeof input === 'string' ? input.trim() : '';
  if (!raw) throw badRequest('invalid_target', '请填写 Pixiv 用户 ID 或用户主页 URL');
  if (raw.length > 2048) throw badRequest('invalid_target', 'Pixiv 用户目标过长');
  if (USER_ID_RE.test(raw)) { const userId = stripZeros(raw); return { target: userId, userId }; }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest('invalid_target', 'Pixiv 用户目标应为数字用户 ID 或 https://www.pixiv.net/users/<id> 形式的 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw badRequest('invalid_target', 'Pixiv 用户 URL 只支持 http/https');
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'pixiv.net' && host !== 'www.pixiv.net' && host !== 'm.pixiv.net') {
    throw badRequest('invalid_target', '只支持 pixiv.net 的用户主页 URL');
  }
  const match = /^\/users\/(\d{1,20})(?:\/(?:illustrations|artworks|manga))?\/?$/.exec(url.pathname);
  if (!match) throw badRequest('invalid_target', 'Pixiv 用户主页 URL 应形如 https://www.pixiv.net/users/<数字ID>');
  const userId = stripZeros(match[1]);
  return { target: userId, userId };
}

function safeBaseUrl(env) {
  const raw = cleanText(env.PIXIV_BASE_URL);
  if (!raw) return DEFAULT_BASE;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_BASE;
    return raw.replace(/\/+$/, '');
  } catch {
    return DEFAULT_BASE;
  }
}

/** 把上游返回的相对/绝对 URL 规范化成 http(s) 绝对地址；不合法返回 null */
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

/** 简单并发上限 + 最小请求间隔的 polite 限速器（进程内共享） */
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

  _pump() {
    if (this._timer) return;
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const wait = Math.max(0, this.nextSlotAt - Date.now());
      if (wait > 0) {
        this._timer = setTimeout(() => {
          this._timer = null;
          this._pump();
        }, wait);
        if (typeof this._timer.unref === 'function') this._timer.unref();
        return;
      }
      const item = this.queue.shift();
      this.active += 1;
      this.nextSlotAt = Date.now() + this.minIntervalMs;
      Promise.resolve()
        .then(() => item.fn())
        .then(item.resolve, item.reject)
        .finally(() => {
          this.active -= 1;
          this._pump();
        });
    }
  }
}

/** 图片/响应体超限错误（内部用；映射为 download_too_large） */
function tooLargeError(limit, kind) {
  return new HttpError(413, 'download_too_large', `${kind || '下载内容'}超过上限 ${limit} 字节`);
}

/**
 * 创建 Pixiv 适配器实例（每个服务端进程一个；注册到 sources registry）。
 * @param {{dataDir:string, env?:Record<string,string|undefined>, warn?:(msg:string)=>void}} options
 */
export function createPixivAdapter({ dataDir, env = process.env, warn = console.warn } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('createPixivAdapter 需要 dataDir');
  const baseUrl = safeBaseUrl(env);
  const baseOrigin = new URL(baseUrl).origin;
  const timeoutMs = envInt(env, 'PIXIV_TIMEOUT_MS', 15000, 100, 120000);
  const imageTimeoutMs = envInt(env, 'PIXIV_IMAGE_TIMEOUT_MS', 30000, 100, 300000);
  const maxRetries = envInt(env, 'PIXIV_MAX_RETRIES', 2, 0, 5);
  const retryBaseMs = envInt(env, 'PIXIV_RETRY_BASE_MS', 400, 0, 10000);
  const retryAfterMaxMs = envInt(env, 'PIXIV_RETRY_AFTER_MAX_MS', 5000, 0, 60000);
  const maxConcurrency = envInt(env, 'PIXIV_MAX_CONCURRENCY', 2, 1, 8);
  const minIntervalMs = envInt(env, 'PIXIV_MIN_INTERVAL_MS', 150, 0, 10000);
  const maxWorks = envInt(env, 'PIXIV_MAX_WORKS', 300, 1, 2000);
  const limiter = new PoliteLimiter({ maxConcurrent: maxConcurrency, minIntervalMs });

  /** 惰性加载 Cookie（只存内存；绝不写日志/响应） */
  let cookieCache;
  function getCookie() {
    if (cookieCache !== undefined) return cookieCache;
    let cookie = cleanText(env.PIXIV_COOKIE);
    if (!cookie) {
      const file = cleanText(env.PIXIV_CREDENTIALS_FILE)
        ? path.resolve(env.PIXIV_CREDENTIALS_FILE)
        : path.join(dataDir, 'pixiv-credentials.json');
      // 同步读取一次（适配器首个请求时），失败只做通用告警，不打印文件内容
      cookie = '';
      try {
        const stat = fs.statSync(file);
        if ((stat.mode & 0o077) !== 0) {
          warn(`[pixiv] 凭证文件权限过宽（建议 chmod 600）：${file}`);
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (isPlainObject(parsed) && typeof parsed.cookie === 'string') cookie = parsed.cookie.trim();
      } catch (err) {
        if (err.code !== 'ENOENT') warn(`[pixiv] 读取凭证文件失败（已按未登录处理）：${file}（${err.code || '解析失败'}）`);
      }
    }
    cookieCache = cookie;
    return cookieCache;
  }

  /** 同源 / pixiv.net / pximg.net（或 mock 同源）才附带 Cookie，避免把凭据发给任意重定向/图片主机 */
  function shouldSendCookie(targetUrl) {
    try {
      const url = new URL(targetUrl);
      if (url.origin === baseOrigin) return true;
      const host = url.hostname.toLowerCase();
      return host === 'pixiv.net' || host.endsWith('.pixiv.net') || host === 'pximg.net' || host.endsWith('.pximg.net');
    } catch {
      return false;
    }
  }

  function requestHeaders(url, kind) {
    const headers = {
      'User-Agent': cleanText(env.PIXIV_USER_AGENT) || DEFAULT_UA,
      Referer: `${baseUrl}/`,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7',
    };
    if (kind === 'image') {
      headers.Accept = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
    } else {
      headers.Accept = 'application/json, text/plain, */*';
      headers['X-Requested-With'] = 'XMLHttpRequest';
    }
    const cookie = getCookie();
    if (cookie && shouldSendCookie(url)) headers.Cookie = cookie;
    return headers;
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (typeof t.unref === 'function') t.unref();
    });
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

  /** 读取响应体并限制最大字节数 */
  async function readLimitedBody(res, maxBytes) {
    const declared = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      throw tooLargeError(maxBytes, '上游响应');
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) {
        try { await res.body.cancel?.(); } catch { /* ignore */ }
        throw tooLargeError(maxBytes, '上游响应');
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * 请求上游（带重定向保护、超时、有限重试、429 Retry-After）。
   * @returns {Promise<{status:number, headers:Headers, buffer:Buffer, contentType:string}>}
   */
  async function requestOnce(url, { kind, timeoutMs: reqTimeoutMs, maxBytes, signal }) {
    const headers = requestHeaders(url, kind);
    return limiter.run(async () => {
      let res;
      try {
        // 统一出站客户端：按全局网络代理设置走代理/直连；不跟随重定向（由 requestUpstream 手动处理）
        res = await httpRequest(url, {
          headers,
          timeoutMs: reqTimeoutMs || timeoutMs,
          maxBytes,
          signal,
        });
      } catch (err) {
        if (signal?.aborted || err?.code === 'job_canceled') throw new HttpError(499, 'job_canceled', '任务已取消');
        if (err instanceof HttpError) {
          // 代理错误（proxy_unreachable/proxy_auth_failed/proxy_timeout/proxy_bad_response）与 download_too_large 原样上抛
          if (['proxy_unreachable', 'proxy_auth_failed', 'proxy_timeout', 'proxy_bad_response', 'download_too_large'].includes(err.code)) throw err;
          throw err;
        }
        if (err && (err.httpClient ? err.kind === 'timeout' : (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ETIMEDOUT'))) {
          throw new HttpError(504, 'upstream_timeout', `Pixiv 请求超时（${reqTimeoutMs || timeoutMs}ms）`);
        }
        const reason = err && err.httpClient ? (err.reason || '网络错误') : (err?.code || '网络错误');
        throw new HttpError(502, 'upstream_error', `无法连接 Pixiv 上游：${reason}`);
      }
      return res;
    });
  }

  /**
   * 下载上游资源（JSON 或图片）。
   * @param {string} url
   * @param {{kind:'json'|'image', timeoutMs?:number, maxBytes:number}} options
   */
  async function requestUpstream(url, { kind, timeoutMs: reqTimeoutMs, maxBytes, signal }) {
    let currentUrl = url;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let res;
      try {
        res = await requestOnce(currentUrl, { kind, timeoutMs: reqTimeoutMs, maxBytes, signal });
        if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
      } catch (err) {
        if (signal?.aborted || err?.code === 'job_canceled') throw new HttpError(499, 'job_canceled', '任务已取消');
        lastError = err;
        if (err.code === 'upstream_timeout' || err.code === 'upstream_error') {
          if (attempt < maxRetries) { await sleep(retryBaseMs * 2 ** attempt); continue; }
        }
        throw err;
      }

      // 手动处理少量同站/目标主机重定向，绝不把 Cookie 带到未授权主机
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (!location) {
          throw new HttpError(502, 'upstream_bad_response', 'Pixiv 返回了无效重定向');
        }
        let next;
        try { next = new URL(location, currentUrl); } catch { throw new HttpError(502, 'upstream_bad_response', 'Pixiv 重定向地址无效'); }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new HttpError(502, 'upstream_bad_response', 'Pixiv 重定向协议不受支持');
        // 只允许同源或 pixiv/pximg 域；跨站重定向直接报错（不跟随）
        const h = next.hostname.toLowerCase();
        if (next.origin !== baseOrigin && !(h === 'pixiv.net' || h.endsWith('.pixiv.net') || h === 'pximg.net' || h.endsWith('.pximg.net'))) {
          throw new HttpError(502, 'upstream_bad_response', 'Pixiv 返回了不受信任的跨站重定向');
        }
        currentUrl = next.href;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const waitHeader = retryAfterMs(res);
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const code = res.status === 429 ? 'rate_limited' : 'upstream_error';
        const msg = res.status === 429 ? 'Pixiv 限流（429），请稍后重试' : `Pixiv 上游错误（HTTP ${res.status}）`;
        lastError = new HttpError(res.status === 429 ? 429 : 502, code, msg);
        if (attempt < maxRetries) {
          await sleep(waitHeader !== null ? waitHeader : retryBaseMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }

      if (res.status === 404 || res.status === 410 || res.status === 401 || res.status === 403) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (res.status === 401 || res.status === 403) {
          if (kind === 'image') throw new HttpError(502, 'upstream_forbidden', `Pixiv 拒绝访问该资源（HTTP ${res.status}）`);
          throw new HttpError(403, 'auth_required', '受限/R-18 内容需要 Pixiv 登录凭证：请在服务端配置 PIXIV_COOKIE 或凭证文件（HTTP 401/403）');
        }
        if (res.status === 410) throw new HttpError(502, 'upstream_gone', 'Pixiv 资源已下线（HTTP 410）');
        throw new HttpError(404, 'upstream_not_found', 'Pixiv 资源不存在（HTTP 404）');
      }

      if (res.status < 200 || res.status >= 300) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw new HttpError(502, 'upstream_error', `Pixiv 返回意外状态 HTTP ${res.status}`);
      }

      const contentType = String(res.headers.get('content-type') || res.contentType || '');
      return { status: res.status, headers: res.headers, buffer: res.buffer, contentType };
    }
    throw lastError || new HttpError(502, 'upstream_error', 'Pixiv 请求失败');
  }

  /** 取 JSON 的 body；Pixiv 业务错误（error:true）映射成明确错误码 */
  async function getJson(pathname) {
    const url = `${baseUrl}${pathname}`;
    const { buffer } = await requestUpstream(url, { kind: 'json', maxBytes: 8 * 1024 * 1024 });
    let data;
    try {
      data = JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new HttpError(502, 'upstream_bad_response', 'Pixiv 返回的不是合法 JSON');
    }
    if (!isPlainObject(data) || data.error === true) {
      const message = cleanText(isPlainObject(data) ? data.message : '') || '未知错误';
      if (/login|ログイン|登录|認証|permission|forbidden|access denied/i.test(message)) {
        throw new HttpError(403, 'auth_required', '受限/R-18 内容需要 Pixiv 登录凭证：请在服务端配置 PIXIV_COOKIE 或凭证文件');
      }
      if (/not found|見つかりません|不存在/i.test(message)) {
        throw new HttpError(404, 'upstream_not_found', 'Pixiv 资源不存在');
      }
      throw new HttpError(502, 'upstream_bad_response', `Pixiv 返回业务错误：${message.slice(0, 160)}`);
    }
    return data.body;
  }

  /**
   * 解析用户资料。
   * @param {string} userId
   */
  async function resolveUser(input) {
    const userId = isPlainObject(input) ? String(input.userId ?? input.target ?? '') : String(input ?? '');
    let body;
    try {
      body = await getJson(`/ajax/user/${encodeURIComponent(userId)}?full=1&lang=zh`);
    } catch (err) {
      if (err.code === 'upstream_not_found') throw new HttpError(404, 'user_not_found', `未找到该 Pixiv 用户：${userId}`);
      throw err;
    }
    if (!isPlainObject(body)) throw new HttpError(502, 'upstream_bad_response', 'Pixiv 用户资料格式异常');
    const name = cleanText(body.name) || `Pixiv 用户 ${userId}`;
    const avatar = normalizeUpstreamUrl(body.imageBig, baseUrl) || normalizeUpstreamUrl(body.image, baseUrl) || null;
    return { id: String(body.userId ?? body.id ?? userId), name, avatar };
  }

  function normalizeTags(rawTags) {
    const list = Array.isArray(rawTags) ? rawTags : isPlainObject(rawTags) && Array.isArray(rawTags.tags) ? rawTags.tags : [];
    const out = [];
    for (const item of list) {
      const tag = cleanText(typeof item === 'string' ? item : isPlainObject(item) ? item.tag : '');
      if (tag && !out.includes(tag)) out.push(tag.slice(0, 64));
      if (out.length >= 50) break;
    }
    return out;
  }

  function normalizePageUrls(rawUrls) {
    if (!isPlainObject(rawUrls)) return { originalUrl: null, regularUrl: null, thumbUrl: null };
    return {
      originalUrl: normalizeUpstreamUrl(rawUrls.original, baseUrl),
      regularUrl: normalizeUpstreamUrl(rawUrls.regular || rawUrls.small, baseUrl),
      thumbUrl: normalizeUpstreamUrl(rawUrls.thumb || rawUrls.small || rawUrls.regular, baseUrl),
    };
  }

  /**
   * 抓取单个作品详情 + 全部页面 URL，规范化成内部 Work 项。
   * 同目录缓存的 works 条目结构；`pages` 为内部下载元数据（API 不直接透出）。
   * @param {string} illustId
   */
  async function fetchIllustWork(illustId) {
    const id = stripZeros(String(illustId));
    if (!USER_ID_RE.test(id)) throw badRequest('invalid_target', '非法作品 ID');
    let detail;
    try {
      detail = await getJson(`/ajax/illust/${encodeURIComponent(id)}?lang=zh`);
    } catch (err) {
      if (err.code === 'upstream_not_found') throw new HttpError(404, 'work_not_found', `Pixiv 作品不存在或已删除：${id}`);
      throw err;
    }
    if (!isPlainObject(detail)) throw new HttpError(502, 'upstream_bad_response', `Pixiv 作品 ${id} 详情格式异常`);

    let pageEntries = [];
    try {
      const pagesBody = await getJson(`/ajax/illust/${encodeURIComponent(id)}/pages?lang=zh`);
      if (Array.isArray(pagesBody)) pageEntries = pagesBody;
    } catch (err) {
      // 旧作品/受限作品可能没有 pages 端点：单页可从 detail.urls 兜底；其它错误（登录/限流/超时）必须上抛
      if (err.code !== 'upstream_not_found' && err.code !== 'upstream_bad_response') throw err;
      pageEntries = [];
    }

    const detailUrls = normalizePageUrls(detail.urls);
    let pages = [];
    if (pageEntries.length > 0) {
      pages = pageEntries.map((entry, index) => {
        const urls = normalizePageUrls(isPlainObject(entry) ? entry.urls : null);
        return {
          page: index,
          originalUrl: urls.originalUrl,
          regularUrl: urls.regularUrl,
          width: Number.isFinite(Number(entry?.width)) ? Number(entry.width) : null,
          height: Number.isFinite(Number(entry?.height)) ? Number(entry.height) : null,
        };
      }).filter((page) => page.originalUrl || page.regularUrl);
    }
    const declaredPageCount = Number(detail.pageCount);
    const pageCount = Number.isFinite(declaredPageCount) && declaredPageCount > 0 ? Math.trunc(declaredPageCount) : pages.length;
    if (pages.length === 0 && pageCount <= 1 && (detailUrls.originalUrl || detailUrls.regularUrl)) {
      pages = [{
        page: 0,
        originalUrl: detailUrls.originalUrl,
        regularUrl: detailUrls.regularUrl,
        width: Number.isFinite(Number(detail.width)) ? Number(detail.width) : null,
        height: Number.isFinite(Number(detail.height)) ? Number(detail.height) : null,
      }];
    }

    const illustTypeRaw = Number(detail.illustType);
    const illustType = Number.isFinite(illustTypeRaw) ? illustTypeRaw : 0;
    const xRestrictRaw = Number(detail.xRestrict);
    const xRestrict = Number.isFinite(xRestrictRaw) ? xRestrictRaw : 0;
    const pagesComplete = pages.length > 0 && pages.length === pageCount;
    const supported = illustType !== 2 && pagesComplete;
    const title = cleanText(detail.title) || `作品 ${id}`;
    return {
      id: `pixiv:${id}`,
      source: 'pixiv',
      sourceId: id,
      title,
      author: cleanText(detail.userName) || null,
      authorId: detail.userId !== undefined && detail.userId !== null && String(detail.userId) !== '' ? String(detail.userId) : null,
      sourceUrl: `https://www.pixiv.net/artworks/${id}`,
      upstreamThumbUrl: detailUrls.thumbUrl || detailUrls.regularUrl || detailUrls.originalUrl || null,
      thumbnail: null, // 由 SubscriptionService 按订阅 id 填成 /thumbs/<subId>/<sourceId>
      pageCount,
      pages,
      pagesComplete,
      tags: normalizeTags(detail.tags),
      xRestrict,
      r18: xRestrict > 0,
      illustType,
      workType: illustType === 2 ? 'ugoira' : illustType === 1 ? 'manga' : 'illust',
      createTime: normalizeDate(detail.createDate),
      width: Number.isFinite(Number(detail.width)) ? Number(detail.width) : null,
      height: Number.isFinite(Number(detail.height)) ? Number(detail.height) : null,
      supported,
      unsupportedReason: illustType === 2 ? 'ugoira' : !pagesComplete ? (pages.length === 0 ? 'pages_unavailable' : 'incomplete_pages') : null,
      liked: false,
      saved: false,
      savedAt: null,
      savedWorkId: null,
    };
  }

  function collectIds(container) {
    if (Array.isArray(container)) {
      return container.map((item) => (isPlainObject(item) ? item.id ?? item.illustId ?? item.workId : item)).filter((v) => v !== undefined && v !== null).map(String);
    }
    if (isPlainObject(container)) return Object.keys(container);
    return [];
  }

  /**
   * 抓取某用户全部插画/漫画（最多 maxWorks 个，按上游 profile/all 的集合顺序截取）。
   * 单个作品详情 404/已删除会跳过；登录/限流/超时等致命错误上抛。
   * @param {string} userId
   * @returns {Promise<{works:any[], totalIds:number, truncated:boolean, skipped:{id:string,code:string}[]}>}
   */
  async function fetchUserWorks(userId) {
    let body;
    try {
      body = await getJson(`/ajax/user/${encodeURIComponent(userId)}/profile/all?lang=zh`);
    } catch (err) {
      if (err.code === 'upstream_not_found') throw new HttpError(404, 'user_not_found', `未找到该 Pixiv 用户：${userId}`);
      throw err;
    }
    if (!isPlainObject(body)) throw new HttpError(502, 'upstream_bad_response', 'Pixiv 用户作品列表格式异常');
    const ids = [];
    const seen = new Set();
    for (const raw of [...collectIds(body.illusts), ...collectIds(body.manga)]) {
      const id = stripZeros(String(raw).trim());
      if (!USER_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    const totalIds = ids.length;
    const selected = ids.slice(0, maxWorks);
    const works = [];
    const skipped = [];
    const chunkSize = Math.max(1, maxConcurrency);
    for (let i = 0; i < selected.length; i += chunkSize) {
      const chunk = selected.slice(i, i + chunkSize);
      const settled = await Promise.allSettled(chunk.map((id) => fetchIllustWork(id)));
      for (let k = 0; k < settled.length; k += 1) {
        const result = settled[k];
        if (result.status === 'fulfilled') {
          works.push(result.value);
        } else {
          const err = result.reason;
          if (err instanceof HttpError && (err.code === 'work_not_found' || err.code === 'upstream_not_found')) {
            skipped.push({ id: chunk[k], code: 'work_not_found' });
            continue;
          }
          // R61.7：Web 回退路径中单个受限/R18 作品（detail/pages 返回 auth_required 或 upstream_forbidden）只跳过该作品，不让整列表失败；限流/网络/上游故障仍上抛。
          if (err instanceof HttpError && (err.code === 'auth_required' || err.code === 'upstream_forbidden')) {
            skipped.push({ id: chunk[k], code: err.code });
            continue;
          }
          throw err;
        }
      }
    }
    works.sort((a, b) => {
      const ta = a.createTime ? Date.parse(a.createTime) : 0;
      const tb = b.createTime ? Date.parse(b.createTime) : 0;
      if (tb !== ta) return tb - ta;
      return Number(b.sourceId) - Number(a.sourceId);
    });
    return { works, totalIds, truncated: totalIds > selected.length, skipped };
  }

  /**
   * 下载图片/缩略图 Buffer（不校验 magic，由调用方校验）。
   * @param {string} rawUrl
   * @param {{maxBytes:number, timeoutMs?:number}} options
   * @returns {Promise<{buffer:Buffer, contentType:string}>}
   */
  async function downloadBinary(rawUrl, { maxBytes, timeoutMs: reqTimeoutMs, signal } = {}) {
    let url;
    try {
      url = new URL(String(rawUrl || ''));
    } catch {
      throw new HttpError(400, 'invalid_url', '图片 URL 不合法');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'invalid_url', '图片 URL 只支持 http/https');
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new TypeError('downloadBinary 需要 maxBytes');
    const { buffer, contentType } = await requestUpstream(url.href, {
      kind: 'image',
      timeoutMs: reqTimeoutMs || imageTimeoutMs,
      maxBytes,
      signal,
    });
    return { buffer, contentType };
  }

  const adapter = {
    id: 'pixiv',
    name: 'Pixiv',
    displayName: 'Pixiv',
    description: 'Pixiv 用户作品订阅（公开作品匿名可读；可选 PIXIV_COOKIE；仅本地落盘，不写 Pixiv 收藏）',
    capabilities: ['subscribe', 'browse', 'like', 'thumbnail'],
    services: [],
    authRequired: false,
    available: true,
    rateLimit: { minIntervalMs, maxConcurrency, pawchiveMode: false },
    limits: { envPrefix: 'PIXIV', cacheTtlMs: 600000, maxPages: 200, maxPageBytes: 50 * 1024 * 1024, maxThumbBytes: 5 * 1024 * 1024 },
    baseUrl,
    maxWorks,
    parseTarget: parsePixivTarget,
    authConfigured: () => Boolean(getCookie()),
    status: () => ({ available: true, authConfigured: Boolean(getCookie()) }),
    resolveUser,
    resolveCreator: resolveUser,
    fetchUserWorks,
    fetchIllustWork,
    creatorFallbackName: (targetInfo) => `Pixiv 用户 ${isPlainObject(targetInfo) ? (targetInfo.userId ?? targetInfo.target ?? '') : String(targetInfo ?? '')}`,
    // 多来源统一适配器接口（SubscriptionService 只依赖以下方法）
    fetchWorks: async (targetInput) => {
      const userId = isPlainObject(targetInput) ? String(targetInput.userId ?? targetInput.target ?? '') : String(targetInput ?? '');
      return fetchUserWorks(userId);
    },
    fetchWorkDetail: async (_targetInput, sourceId) => fetchIllustWork(sourceId),
    workIdFor: (_targetInput, sourceId) => `pixiv:${sourceId}`,
    workDirFor: (_targetInput, sourceId) => `pixiv_${sourceId}`,
    sourceUrlFor: (_targetInput, sourceId) => `https://www.pixiv.net/artworks/${sourceId}`,
    isValidSourceId: (value) => /^\d{1,20}$/.test(String(value ?? '')),
    downloadBinary,
  };
  // SourceAdapter 契约别名（registry.mjs 文档中的正式名称；旧名称保留兼容）
  adapter.listWorks = adapter.fetchWorks;
  adapter.getWorkDetail = adapter.fetchWorkDetail;
  adapter.downloadAsset = adapter.downloadBinary;
  return adapter;
}
