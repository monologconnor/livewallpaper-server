// R61.2：Pixiv App API 客户端（OAuth Bearer；只读 following/bookmarks + 用户触发的 follow/unfollow/bookmark add/delete）。
// 经 http-client 统一代理/超时；独立保守 limiter；不打印/不返回 token。
import { HttpError, badRequest } from '../errors.mjs';
import { httpRequest } from '../http-client.mjs';

const APP_UA = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)';
function envText(env, key, fallback = '') { const v = env[key]; return typeof v === 'string' && v.trim() ? v.trim() : fallback; }
function safeBase(raw, fallback) { try { const u = new URL(raw); return (u.protocol === 'http:' || u.protocol === 'https:') ? raw.replace(/\/+$/, '') : fallback; } catch { return fallback; } }
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

/**
 * R61.7：把 App API illust 对象映射为内部 Work（对齐 pixiv.mjs fetchIllustWork / subscriptions 的缓存、缩略图、预览、保存所需字段）。
 * 不逐作品发请求；R18 保留在列表（xRestrict>0 → r18/isR18=true）；不返回 token/标题日志。
 */
export function mapPixivAppIllust(raw, { baseUrl = 'https://www.pixiv.net' } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').replace(/^0+(?=\d)/, '');
  if (!/^\d{1,20}$/.test(id)) return null;
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const norm = (value) => { const s = clean(value); if (!s) return null; try { const u = new URL(s, `${baseUrl}/`); return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : null; } catch { return null; } };
  const user = raw.user && typeof raw.user === 'object' ? raw.user : {};
  const urls = raw.image_urls && typeof raw.image_urls === 'object' ? raw.image_urls : {};
  const illustType = Number.isFinite(Number(raw.type ?? raw.illustType ?? raw.illust_type)) ? Number(raw.type ?? raw.illustType ?? raw.illust_type) : 0;
  const xRestrict = Number.isFinite(Number(raw.x_restrict ?? raw.xRestrict ?? raw.restrict)) ? Number(raw.x_restrict ?? raw.xRestrict ?? raw.restrict) : 0;
  const dateRaw = raw.create_date ?? raw.createDate ?? raw.createTime;
  const dt = dateRaw ? new Date(dateRaw) : null; const createTime = dt && !Number.isNaN(dt.getTime()) ? dt.toISOString() : null;
  const tags = Array.isArray(raw.tags) ? [...new Set(raw.tags.map((x) => clean(typeof x === 'string' ? x : x && typeof x === 'object' ? (x.tag || x.name) : '')).filter(Boolean).map((x) => x.slice(0, 64)))].slice(0, 50) : [];
  const metaPages = Array.isArray(raw.meta_pages) ? raw.meta_pages : [];
  let pages = [];
  for (const entry of metaPages) {
    const pu = entry && typeof entry === 'object' && entry.image_urls && typeof entry.image_urls === 'object' ? entry.image_urls : {};
    const originalUrl = norm(pu.original || pu.large || pu.medium);
    const regularUrl = norm(pu.large || pu.medium || pu.original || pu.square_medium);
    if (!originalUrl && !regularUrl) continue;
    pages.push({ page: pages.length, originalUrl, regularUrl, width: Number.isFinite(Number(entry?.width)) ? Number(entry.width) : null, height: Number.isFinite(Number(entry?.height)) ? Number(entry.height) : null });
  }
  if (pages.length === 0) {
    const single = raw.meta_single_page && typeof raw.meta_single_page === 'object' ? raw.meta_single_page : {};
    const originalUrl = norm(single.original_image_url || urls.original || urls.large || urls.medium || urls.square_medium);
    const regularUrl = norm(urls.large || urls.medium || urls.square_medium || urls.original || single.original_image_url);
    if (originalUrl || regularUrl) pages = [{ page: 0, originalUrl, regularUrl, width: Number.isFinite(Number(raw.width)) ? Number(raw.width) : null, height: Number.isFinite(Number(raw.height)) ? Number(raw.height) : null }];
  }
  const declared = Number(raw.page_count ?? raw.pageCount);
  const pageCount = Number.isFinite(declared) && declared > 0 ? Math.trunc(declared) : pages.length;
  const pagesComplete = pages.length > 0 && pages.length === pageCount;
  const supported = illustType !== 2 && pagesComplete;
  const title = clean(raw.title) || `作品 ${id}`;
  const author = clean(user.name) || null;
  const authorId = user.id !== undefined && user.id !== null && String(user.id) !== '' ? String(user.id) : null;
  const upstreamThumbUrl = norm(urls.square_medium || urls.medium || urls.square_120 || urls.large || urls.original || urls.px_128x128 || urls.px_480mw || urls.small);
  const r18 = xRestrict > 0;
  const workType = illustType === 2 ? 'ugoira' : illustType === 1 ? 'manga' : 'illust';
  return {
    id: `pixiv:${id}`, source: 'pixiv', sourceId: id, title, name: title, author, authorId,
    sourceUrl: `https://www.pixiv.net/artworks/${id}`, upstreamThumbUrl, thumbnail: null,
    pageCount, pages, pagesComplete, tags, xRestrict, r18, isR18: r18, illustType, workType, createTime,
    width: Number.isFinite(Number(raw.width)) ? Number(raw.width) : null, height: Number.isFinite(Number(raw.height)) ? Number(raw.height) : null,
    supported, unsupportedReason: illustType === 2 ? 'ugoira' : !pagesComplete ? (pages.length === 0 ? 'pages_unavailable' : 'incomplete_pages') : null,
    liked: false, saved: false, savedAt: null, savedWorkId: null, archives: [],
  };
}


export class PixivAppClient {
  constructor({ auth, env = process.env, warn = console.warn } = {}) {
    this.auth = auth; this.env = env; this.warn = typeof warn === 'function' ? warn : console.warn;
    this.baseUrl = safeBase(envText(env, 'PIXIV_APP_API_BASE_URL', safeBase(envText(env, 'PIXIV_APP_BASE_URL', 'https://app-api.pixiv.net'), 'https://app-api.pixiv.net')), 'https://app-api.pixiv.net');
    this.timeoutMs = Math.min(120000, Math.max(1000, Number.parseInt(envText(env, 'PIXIV_APP_TIMEOUT_MS', '30000'), 10) || 30000));
    this.minIntervalMs = Math.min(5000, Math.max(0, Number.parseInt(envText(env, 'PIXIV_APP_MIN_INTERVAL_MS', '120'), 10) || 0));
    this.maxPages = Math.min(100, Math.max(1, Number.parseInt(envText(env, 'PIXIV_APP_MAX_PAGES', '40'), 10) || 40));
    this.pageLimit = Math.min(100, Math.max(1, Number.parseInt(envText(env, 'PIXIV_APP_PAGE_LIMIT', '100'), 10) || 100));
    // R61.7：作者作品 App API 每类型（illust/manga）最多翻页数（默认 2 → 通常 ≤60 条/类型；1–10）
    this.userWorksMaxPages = Math.min(10, Math.max(1, Number.parseInt(envText(env, 'PIXIV_APP_USER_WORKS_MAX_PAGES', '2'), 10) || 2));
    this.networkRetryBackoffMs = Math.min(5000, Math.max(0, Number.parseInt(envText(env, 'PIXIV_APP_NETWORK_RETRY_BACKOFF_MS', '600'), 10) || 0));
    this._lastRequestAt = 0; this._chain = Promise.resolve();
  }

  _headers(token, withForm = false) {
    const h = { 'User-Agent': APP_UA, 'App-OS': 'android', 'App-OS-Version': '11', 'App-Version': '5.0.234', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7', Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://app-api.pixiv.net/' };
    if (withForm) h['Content-Type'] = 'application/x-www-form-urlencoded';
    return h;
  }

  async _raw(pathname, { method = 'GET', query = null, form = null, token, signal } = {}) {
    // 支持绝对 next_url（仅允许与配置的 App API 同源，避免把 Bearer token 发往其它主机/协议）
    const base = new URL(`${this.baseUrl}/`);
    const url = new URL(pathname, base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API 请求地址协议无效');
    if (url.origin !== base.origin) throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API 请求地址指向其他主机，已拒绝');
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const body = form ? new URLSearchParams(form).toString() : null;
    const wait = Math.max(0, this._lastRequestAt + this.minIntervalMs - Date.now()); if (wait > 0) await sleep(wait);
    this._lastRequestAt = Date.now();
    let res;
    try { res = await httpRequest(url.href, { method, headers: this._headers(token, Boolean(body)), body, timeoutMs: this.timeoutMs, maxBytes: 16 * 1024 * 1024, signal }); }
    catch (err) { if (err?.code === 'job_canceled') throw err; if (err?.code === 'proxy_timeout' || err?.code === 'proxy_unreachable' || err?.code === 'proxy_auth_failed') throw err; throw new HttpError(502, 'upstream_unreachable', `Pixiv App API 请求失败：${err?.code || '网络错误'}`); }
    let json = null; try { json = JSON.parse(res.buffer.toString('utf8')); } catch { /* ignore */ }
    return { status: res.status, json, headers: res.headers };
  }

  async request(pathname, opts = {}) {
    // R61.4c：仅幂等 GET 允许重试（默认最多 1 次）；POST 写操作默认完全不重试，避免 follow/bookmark 重复写。
    const method = typeof opts.method === 'string' ? opts.method.toUpperCase() : 'GET';
    const defaultRetries = method === 'GET' ? 1 : 0;
    const retries = opts.retries !== undefined && Number.isFinite(Number(opts.retries)) ? Math.max(0, Math.min(5, Math.trunc(Number(opts.retries)))) : defaultRetries;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let token;
      try { token = await this.auth.ensureAccessToken(); } catch (err) { throw err instanceof HttpError ? err : new HttpError(401, 'auth_required', '需要 Pixiv OAuth 登录'); }
      let res;
      try { res = await this._raw(pathname, { ...opts, method, token }); }
      catch (err) {
        if (err?.code === 'job_canceled') throw err;
        // 网络/超时类（socket reset、ETIMEDOUT、upstream_unreachable、proxy_timeout/proxy_unreachable）只对 GET 做 1 次短退避重试；
        // 认证类（proxy_auth_failed）、取消、明确的 upstream_bad_response 等不重试。
        const networkErr = err instanceof HttpError ? (err.code === 'upstream_unreachable' || err.code === 'upstream_timeout') : ['proxy_timeout', 'proxy_unreachable', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'socket hang up', 'request timeout'].includes(String(err?.code || err?.message || ''));
        if (method === 'GET' && attempt < retries && networkErr) { lastErr = err; await sleep(this.networkRetryBackoffMs); continue; }
        // 网络/超时错误统一映射为 502 upstream_unreachable（保留可重试语义；不把 raw proxy_timeout 泄漏成 500）
        if (networkErr && !(err instanceof HttpError)) throw new HttpError(502, 'upstream_unreachable', `Pixiv App API 请求失败：${err?.code || err?.message || '网络错误'}`);
        throw err;
      }
      if (res.status === 401) {
        this.auth.invalidateAccessToken();
        if (attempt < retries) { try { await this.auth.ensureAccessToken(); continue; } catch (err) { throw err instanceof HttpError ? err : new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录（OAuth）'); } }
        throw new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录（OAuth）');
      }
      if (res.status === 403 || res.status === 404) {
        if (pathname.includes('/bookmark/delete') || pathname.includes('/follow/delete')) return { status: res.status, json: res.json, headers: res.headers };
        throw new HttpError(res.status === 404 ? 404 : 403, res.status === 404 ? 'upstream_not_found' : 'upstream_forbidden', `Pixiv App API ${res.status === 404 ? '资源不存在' : '拒绝访问'}`);
      }
      if (res.status === 429) { lastErr = new HttpError(429, 'rate_limited', 'Pixiv App API 限流，请稍后重试'); if (attempt < retries) { const ra = Number(res.headers.get('retry-after')); await sleep(Math.min(5000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 800)); continue; } throw lastErr; }
      if (res.status >= 500) { lastErr = new HttpError(502, 'upstream_error', `Pixiv App API 上游错误（HTTP ${res.status}）`); if (attempt < retries) { await sleep(500 * (attempt + 1)); continue; } throw lastErr; }
      if (res.status < 200 || res.status >= 300) throw new HttpError(502, 'upstream_bad_response', `Pixiv App API 返回 HTTP ${res.status}`);
      return res;
    }
    throw lastErr || new HttpError(502, 'upstream_error', 'Pixiv App API 请求失败');
  }

  _resolveNextUrl(rawNext) {
    try {
      const base = new URL(`${this.baseUrl}/`);
      const u = new URL(rawNext, base);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API next_url 协议无效');
      if (u.origin !== base.origin) throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API next_url 指向其他主机，已拒绝');
      return u.href;
    } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API next_url 无效'); }
  }

  async _paged(pathname, query, listKey, { unwrapUser = false, maxPages = this.maxPages, pageLimit = this.pageLimit } = {}) {
    const out = []; let offset = 0; let truncated = false; let nextUrl = null;
    const pageCap = Math.min(this.maxPages, Math.max(1, Number.isFinite(Number(maxPages)) ? Math.trunc(Number(maxPages)) : this.maxPages));
    const reqLimit = Math.min(100, Math.max(1, Number.isFinite(Number(pageLimit)) ? Math.trunc(Number(pageLimit)) : this.pageLimit));
    for (let page = 0; page < pageCap; page += 1) {
      // 首屏与旧 mock 兼容：带 query + offset/limit；后续优先直接请求上一页返回的 next_url（不依赖 limit 或列表长度）。
      const res = nextUrl
        ? await this.request(nextUrl, { method: 'GET' })
        : await this.request(pathname, { method: 'GET', query: { ...query, offset, limit: reqLimit } });
      const body = res.json && typeof res.json === 'object' ? res.json : {};
      let rawList = null;
      if (Array.isArray(body[listKey])) rawList = body[listKey];
      else if (Array.isArray(body.user_previews)) rawList = body.user_previews;
      else if (Array.isArray(body.users)) rawList = body.users;
      else if (Array.isArray(body.illusts)) rawList = body.illusts;
      if (!rawList) rawList = [];
      let items = rawList;
      if (unwrapUser) items = rawList.map((item) => (item && typeof item === 'object' && item.user && typeof item.user === 'object' ? item.user : item)).filter((item) => item && typeof item === 'object');
      if (items.length === 0) break; // 空列表：停止，不视作截断
      out.push(...items);
      const rawNext = typeof body.next_url === 'string' && body.next_url.trim() ? body.next_url.trim() : null;
      if (rawNext) {
        // 真实 App API：next_url 是当前页之后仍有数据；达到 maxPages 仍有 next_url → truncated=true（不静默当作完整）。
        if (page + 1 >= pageCap) { truncated = true; break; }
        nextUrl = this._resolveNextUrl(rawNext);
        continue;
      }
      // 旧 mock / 旧 App API 兼容：老形状 `users` 无 next_url（始终 null）但按 offset 分页；继续 offset 直到空页。
      // 真实新形状使用 user_previews / 书签 illusts 且以 next_url 为准：next_url=null 即最后一页，绝不凭 list.length 猜测。
      const legacyUsers = unwrapUser && Array.isArray(body.users) && !Array.isArray(body.user_previews);
      if (legacyUsers && rawList.length > 0) { offset += rawList.length; nextUrl = null; continue; }
      break;
    }
    return { items: out, truncated };
  }

  async following(ownUserId, restrict) { return this._paged('/v1/user/following', { user_id: ownUserId, restrict }, 'user_previews', { unwrapUser: true }); }
  async bookmarks(ownUserId, restrict, kind = 'illust') { return this._paged(`/v1/user/bookmarks/${kind}`, { user_id: ownUserId, restrict }, 'illusts'); }
  /** R61.7：OAuth App API 作者作品（/v1/user/illusts，不带 filter=for_ios；真实每页 30 条，按 next_url 翻页，默认每类型最多 userWorksMaxPages 页）。 */
  async userIllusts(userId, type, { maxPages = this.userWorksMaxPages, pageLimit = 30 } = {}) {
    const t = type === 'manga' ? 'manga' : 'illust';
    return this._paged('/v1/user/illusts', { user_id: String(userId), type: t }, 'illusts', { maxPages: Math.min(this.userWorksMaxPages, Math.max(1, maxPages || this.userWorksMaxPages)), pageLimit });
  }

  /** R61.7：单作品 App API 详情（/v1/illust/detail?illust_id=），供保存/修复/详情路径使用；不逐作品用于列表。 */
  async illustDetail(illustId) {
    const res = await this.request('/v1/illust/detail', { method: 'GET', query: { illust_id: String(illustId) } });
    const body = res.json && typeof res.json === 'object' ? res.json : {};
    const illust = body.illust && typeof body.illust === 'object' ? body.illust : (Array.isArray(body.illusts) && body.illusts[0]) || null;
    if (!illust || typeof illust !== 'object') throw new HttpError(502, 'upstream_bad_response', 'Pixiv App API 作品详情格式异常');
    return illust;
  }

  async followUser(ownUserId, targetUserId, restrict) { return this.request('/v1/user/follow/add', { method: 'POST', form: { user_id: ownUserId, target_user_id: targetUserId, restrict } }); }
  async unfollowUser(ownUserId, targetUserId) { return this.request('/v1/user/follow/delete', { method: 'POST', form: { user_id: ownUserId, target_user_id: targetUserId } }); }
  async bookmarkAdd(illustId, restrict) { return this.request('/v2/illust/bookmark/add', { method: 'POST', form: { illust_id: String(illustId), restrict } }); }
  async bookmarkDelete(illustId) { return this.request('/v2/illust/bookmark/delete', { method: 'POST', form: { illust_id: String(illustId) } }); }
}
