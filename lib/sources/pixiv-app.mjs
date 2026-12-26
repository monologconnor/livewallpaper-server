// R61.2：Pixiv App API 客户端（OAuth Bearer；只读 following/bookmarks + 用户触发的 follow/unfollow/bookmark add/delete）。
// 经 http-client 统一代理/超时；独立保守 limiter；不打印/不返回 token。
import { HttpError, badRequest } from '../errors.mjs';
import { httpRequest } from '../http-client.mjs';

const APP_UA = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)';
function envText(env, key, fallback = '') { const v = env[key]; return typeof v === 'string' && v.trim() ? v.trim() : fallback; }
function safeBase(raw, fallback) { try { const u = new URL(raw); return (u.protocol === 'http:' || u.protocol === 'https:') ? raw.replace(/\/+$/, '') : fallback; } catch { return fallback; } }
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

export class PixivAppClient {
  constructor({ auth, env = process.env, warn = console.warn } = {}) {
    this.auth = auth; this.env = env; this.warn = typeof warn === 'function' ? warn : console.warn;
    this.baseUrl = safeBase(envText(env, 'PIXIV_APP_API_BASE_URL', safeBase(envText(env, 'PIXIV_APP_BASE_URL', 'https://app-api.pixiv.net'), 'https://app-api.pixiv.net')), 'https://app-api.pixiv.net');
    this.timeoutMs = Math.min(120000, Math.max(1000, Number.parseInt(envText(env, 'PIXIV_APP_TIMEOUT_MS', '30000'), 10) || 30000));
    this.minIntervalMs = Math.min(5000, Math.max(0, Number.parseInt(envText(env, 'PIXIV_APP_MIN_INTERVAL_MS', '120'), 10) || 0));
    this.maxPages = Math.min(100, Math.max(1, Number.parseInt(envText(env, 'PIXIV_APP_MAX_PAGES', '40'), 10) || 40));
    this.pageLimit = Math.min(100, Math.max(1, Number.parseInt(envText(env, 'PIXIV_APP_PAGE_LIMIT', '100'), 10) || 100));
    this._lastRequestAt = 0; this._chain = Promise.resolve();
  }

  _headers(token, withForm = false) {
    const h = { 'User-Agent': APP_UA, 'App-OS': 'android', 'App-OS-Version': '11', 'App-Version': '5.0.234', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7', Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://app-api.pixiv.net/' };
    if (withForm) h['Content-Type'] = 'application/x-www-form-urlencoded';
    return h;
  }

  async _raw(pathname, { method = 'GET', query = null, form = null, token, signal } = {}) {
    const url = new URL(`${this.baseUrl}${pathname}`);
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
    const { retries = 1 } = opts; let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let token;
      try { token = await this.auth.ensureAccessToken(); } catch (err) { throw err instanceof HttpError ? err : new HttpError(401, 'auth_required', '需要 Pixiv OAuth 登录'); }
      const res = await this._raw(pathname, { ...opts, token });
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

  async _paged(pathname, query, listKey) {
    const out = []; let offset = 0; let truncated = false;
    for (let page = 0; page < this.maxPages; page += 1) {
      const res = await this.request(pathname, { method: 'GET', query: { ...query, offset, limit: this.pageLimit } });
      const body = res.json && typeof res.json === 'object' ? res.json : {};
      const list = Array.isArray(body[listKey]) ? body[listKey] : Array.isArray(body.illusts) ? body.illusts : Array.isArray(body.users) ? body.users : [];
      if (list.length === 0) break;
      out.push(...list);
      if (list.length < this.pageLimit) break;
      offset += list.length;
      if (page === this.maxPages - 1) truncated = true;
    }
    return { items: out, truncated };
  }

  async following(ownUserId, restrict) { return this._paged('/v1/user/following', { user_id: ownUserId, restrict }, 'users'); }
  async bookmarks(ownUserId, restrict, kind = 'illust') { return this._paged(`/v1/user/bookmarks/${kind}`, { user_id: ownUserId, restrict }, 'illusts'); }
  async followUser(ownUserId, targetUserId, restrict) { return this.request('/v1/user/follow/add', { method: 'POST', form: { user_id: ownUserId, target_user_id: targetUserId, restrict } }); }
  async unfollowUser(ownUserId, targetUserId) { return this.request('/v1/user/follow/delete', { method: 'POST', form: { user_id: ownUserId, target_user_id: targetUserId } }); }
  async bookmarkAdd(illustId, restrict) { return this.request('/v2/illust/bookmark/add', { method: 'POST', form: { illust_id: String(illustId), restrict } }); }
  async bookmarkDelete(illustId) { return this.request('/v2/illust/bookmark/delete', { method: 'POST', form: { illust_id: String(illustId) } }); }
}
