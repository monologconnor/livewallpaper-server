// R61.2：Pixiv OAuth PKCE 账号层（每 Profile 独立；token 仅服务端，不返回客户端/不落日志/不写 saved-jobs）。
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, badRequest } from '../errors.mjs';
import { httpRequest } from '../http-client.mjs';
import { writeJsonAtomic } from '../store.mjs';

const DEFAULT_WEB_LOGIN = 'https://app-api.pixiv.net/web/v1/login';
const DEFAULT_TOKEN_URL = 'https://oauth.secure.pixiv.net/auth/token';
const APP_UA = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)';
const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const HASH_SECRET = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const REDIRECT_URI = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback';
const DEFAULT_SETTINGS = { followSync: true, followVisibility: 'private', bookmarkVisibility: 'private', syncBookmarks: true, firstImportDone: true };

function envText(env, key, fallback = '') { const v = env[key]; return typeof v === 'string' && v.trim() ? v.trim() : fallback; }
function validBase(raw, fallback) { try { const u = new URL(raw); return (u.protocol === 'http:' || u.protocol === 'https:') ? raw.replace(/\/+$/, '') : fallback; } catch { return fallback; } }
function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function sha256b64url(text) { return crypto.createHash('sha256').update(text).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function writeSecureJson(file, data, mode = 0o600) {
  const dir = path.dirname(file); await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`);
  await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  try { await fsp.chmod(tmp, mode).catch(() => {}); await fsp.rename(tmp, file); await fsp.chmod(file, mode).catch(() => {}); } catch (err) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw err; }
}


/**
 * R61.4a：从用户粘贴的文本提取 Pixiv OAuth code（以及可选 state，仅当调用方没有 body.state 时参考）。
 * 支持：callback URL / pixiv://account/login?... / accounts.pixiv.net/post-redirect?return_to=<嵌套 URL>（可多重 URL 编码）/
 *       code=...&via=login / 裸 code；绝不把 code_challenge 当 code。返回 {code, state}（字符串或 null）。
 * 注意：state 的一次性/过期校验仍由 exchange 对 body.state（页面内存中的本次 state）执行，这里不放宽任何校验。
 */
export function parsePixivCodeOrUrl(input) {
  const seen = new Set();
  function cleanState(v) { return typeof v === 'string' ? v.trim().slice(0, 512) : ''; }
  function cleanCode(raw) {
    if (typeof raw !== 'string') return null;
    let text = raw.trim();
    if (!text || text.length > 4096) return null;
    if (/%[0-9a-f]{2}/i.test(text)) { try { text = decodeURIComponent(text); } catch { return null; } }
    text = text.trim();
    if (!text || text.length > 1024) return null;
    // OAuth authorization code：仅允许 URL-safe/common opaque 字符，拒绝空白/控制/URL 分隔符；不接收 code_challenge 这类参数名。
    if (!/^[A-Za-z0-9._~+\-=\/]{1,512}$/.test(text)) return null;
    return text;
  }
  function walk(raw, depth) {
    if (depth > 8 || typeof raw !== 'string') return { code: null, state: '' };
    const text = raw.trim();
    if (!text || text.length > 8192 || seen.has(text)) return { code: null, state: '' };
    seen.add(text);
    // 已是一个带 scheme 的 URL（https/http/pixiv）；pixiv:// 为自定义协议
    if (/^(?:https?|pixiv):\/\//i.test(text)) {
      let u; try { u = new URL(text); } catch { return { code: null, state: '' }; }
      let code = cleanCode(u.searchParams.get('code') || '');
      let state = cleanState(u.searchParams.get('state') || '');
      const rt = u.searchParams.get('return_to');
      if (!code && rt) { const sub = walk(rt, depth + 1); code = sub.code; state = state || sub.state; }
      if (!code && u.hash && u.hash.length > 1) { // 兜底：少数回调把 code 放在 fragment（不覆盖 query 的 code）
        try { const hp = new URLSearchParams(u.hash.slice(1)); code = cleanCode(hp.get('code') || ''); state = state || cleanState(hp.get('state') || ''); } catch { /* ignore */ }
      }
      return { code, state };
    }
    // 整体被 URL-encode 的 URL / 被多重编码的字符串：解一层再递归（仅当尚未出现直接 code= 键）
    if (/%[0-9a-f]{2}/i.test(text) && !/(?:^|[?&])code=/.test(text)) {
      try { const dec = decodeURIComponent(text); if (dec !== text) return walk(dec, depth + 1); } catch { /* fallthrough */ }
    }
    // 可能为相对地址/回调路径/query string/code=...&via=login/裸 code
    let query = text;
    let fragment = '';
    const hashIdx = query.indexOf('#'); if (hashIdx >= 0) { fragment = query.slice(hashIdx + 1); query = query.slice(0, hashIdx); }
    const qIdx = query.indexOf('?'); if (qIdx >= 0) query = query.slice(qIdx + 1);
    let code = null; let state = '';
    if (/(?:^|[?&])code=/.test(query) || /(?:^|[?&])return_to=/.test(query) || /(?:^|[?&])state=/.test(query)) {
      let params = null;
      try { params = new URLSearchParams(query); } catch { params = null; }
      if (params) {
        code = cleanCode(params.get('code') || '');
        state = cleanState(params.get('state') || '');
        const rt = params.get('return_to');
        if (!code && rt) { const sub = walk(rt, depth + 1); code = sub.code; state = state || sub.state; }
      }
    }
    if (!code && fragment) {
      try { const hp = new URLSearchParams(fragment); code = cleanCode(hp.get('code') || ''); state = state || cleanState(hp.get('state') || ''); } catch { /* ignore */ }
    }
    // 裸 code（只允许不带 URL/query 分隔符的 opaque 字符串；code_challenge=... 因含 '=' 不会落到这里）
    if (!code && !/[?&=&#]/.test(text)) code = cleanCode(text);
    return { code: code || null, state };
  }
  return walk(typeof input === 'string' ? input : '', 0);
}


const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (typeof t.unref === 'function') t.unref(); });
function _safeErrCode(err) { const c = String(err?.code || ''); return /^[A-Za-z0-9_.-]{1,40}$/.test(c) ? c : 'network_error'; }
function _collectTokenErrorText(json, rawText) {
  const parts = [];
  const add = (v) => { if (typeof v === 'string' && v.trim()) parts.push(v.trim()); };
  if (json && typeof json === 'object') {
    add(json.error); add(json.error_description); add(json.message); add(json.errors?.system?.message); add(json.errors?.system?.code); add(json.errors?.password);
    if (Array.isArray(json.errors)) for (const e of json.errors) { add(e); if (e && typeof e === 'object') { add(e.message); add(e.code); } }
    else if (json.errors && typeof json.errors === 'object') for (const v of Object.values(json.errors)) { if (typeof v === 'string') add(v); else if (v && typeof v === 'object') { add(v.message); add(v.code); add(v.user_message); } }
    if (json.response && typeof json.response === 'object') { add(json.response.error); add(json.response.message); add(json.response.errors?.system?.message); }
  } else if (typeof rawText === 'string' && rawText.trim()) { parts.push(rawText.slice(0, 500)); }
  return parts.join(' | ').slice(0, 1200);
}
function _isDefinitiveRefreshInvalid(httpStatus, json, errorText) {
  if (!json || (httpStatus !== 400 && httpStatus !== 401)) return false; // HTML/空响应/其它 HTTP 状态一律按可重试处理，不永久登出
  const t = String(errorText || '').toLowerCase();
  if (!t) return false;
  if (/\binvalid[_ -]?grant\b/.test(t)) return true;
  if (/\binvalid[_ -]?refresh[_ -]?token\b/.test(t)) return true;
  if (/refresh[_ -]?token/.test(t) && /\b(expired|revoked|invalid|not found|unknown|deleted|unrecognized)\b/.test(t)) return true;
  if (httpStatus === 401 && /\binvalid[_ -]?token\b/.test(t)) return true;
  if (/\brefresh token (has )?(expired|been revoked|is invalid|is expired|was revoked|is not valid)\b/.test(t)) return true;
  return false;
}

export class PixivAuthService {
  constructor({ profileDir, env = process.env, warn = console.warn, baseDataDir = '' } = {}) {
    if (!profileDir) throw new TypeError('PixivAuthService 需要 profileDir');
    this.profileDir = profileDir; this.env = env; this.warn = typeof warn === 'function' ? warn : console.warn; this.baseDataDir = baseDataDir;
    this.tokenFile = path.join(profileDir, 'pixiv-auth.json');
    this.settingsFile = path.join(profileDir, 'pixiv-auth-settings.json');
    this.webLoginUrl = validBase(envText(env, 'PIXIV_WEB_LOGIN_URL', validBase(envText(env, 'PIXIV_OAUTH_BASE_URL', 'https://app-api.pixiv.net'), 'https://app-api.pixiv.net') + '/web/v1/login'), DEFAULT_WEB_LOGIN);
    this.tokenUrl = validBase(envText(env, 'PIXIV_OAUTH_TOKEN_URL', validBase(envText(env, 'PIXIV_OAUTH_BASE_URL', 'https://oauth.secure.pixiv.net'), 'https://oauth.secure.pixiv.net') + '/auth/token'), DEFAULT_TOKEN_URL);
    this.timeoutMs = Math.min(120000, Math.max(1000, Number.parseInt(envText(env, 'PIXIV_TIMEOUT_MS', '30000'), 10) || 30000));
    // R61.6：token endpoint 单次超时默认≤18s（3 次尝试总时长 <60s；可用 PIXIV_TOKEN_TIMEOUT_MS 覆盖）；refresh 内部 0/700ms/1800ms 短退避。
    const rawTokenTimeout = Number.parseInt(envText(env, 'PIXIV_TOKEN_TIMEOUT_MS', '18000'), 10);
    this.tokenTimeoutMs = Math.min(60000, Math.max(1000, Number.isFinite(rawTokenTimeout) ? rawTokenTimeout : Math.min(this.timeoutMs, 18000)));
    const rawDelays = env.PIXIV_REFRESH_RETRY_DELAYS_MS === undefined ? '700,1800' : String(env.PIXIV_REFRESH_RETRY_DELAYS_MS);
    this.refreshRetryDelays = rawDelays.split(',').map((x) => Number.parseInt(x, 10)).filter((x) => Number.isFinite(x) && x >= 0).slice(0, 3);
    this.expiryMarginMs = Math.max(0, Number.parseInt(envText(env, 'PIXIV_TOKEN_EXPIRY_MARGIN_MS', '60000'), 10) || 0);
    this.loginTtlMs = Math.max(100, Math.min(3600000, Number.parseInt(envText(env, 'PIXIV_LOGIN_TTL_MS', '600000'), 10) || 600000));
    this.pending = new Map();
    this.tokens = null; this.needsRelogin = false; this.invalidRefresh = false; this.lastError = null;
    this.settings = { ...DEFAULT_SETTINGS };
    this._refreshPromise = null;
    this._loaded = false;
    // R61.5：登录成功/退出的可选回调（由 Profile 的 PixivAccountService 注入；自动同步关注使用；不涉及 token 输出）
    this.onAuthSuccess = null; this.onLogout = null;
  }

  async init() {
    if (this._loaded) return;
    this._loaded = true;
    try {
      const parsed = JSON.parse(await fsp.readFile(this.tokenFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && (typeof parsed.accessToken === 'string' || typeof parsed.refreshToken === 'string')) {
        this.tokens = {
          accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '',
          refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
          userId: parsed.userId ? String(parsed.userId) : null,
          name: typeof parsed.name === 'string' ? parsed.name : '',
          avatarUrl: typeof parsed.avatarUrl === 'string' ? parsed.avatarUrl : null,
          tokenExpiresAt: Number.isFinite(Number(parsed.tokenExpiresAt)) ? Number(parsed.tokenExpiresAt) : 0,
        };
        this.needsRelogin = parsed.needsRelogin === true;
        this.invalidRefresh = parsed.invalidRefresh === true;
        this.lastError = typeof parsed.lastError === 'string' && /^[a-z0-9_]{1,60}$/i.test(parsed.lastError) ? parsed.lastError : null;
        const hasRefresh = Boolean(this.tokens.refreshToken);
        // R61.6 迁移：旧版本先持久化 needsRelogin:true，可能只是 refresh 瞬时网络失败；无 invalidRefresh 标记且有 refreshToken → 视为可重试。
        if (this.invalidRefresh) { this.needsRelogin = true; }
        else if (this.needsRelogin) {
          if (hasRefresh) {
            this.needsRelogin = false; this.invalidRefresh = false; this.lastError = 'pixiv_refresh_unavailable';
            await this._persistTokenFlags();
            this.warn('[pixiv-auth] 检测到旧版本 needsRelogin=true 且无 invalidRefresh 标记：已恢复为可重试续期（保留 token/refresh，不再强制重登）');
          } else { this.needsRelogin = true; }
        }
      }
      try { const st = await fsp.stat(this.tokenFile); if ((st.mode & 0o077) !== 0) await fsp.chmod(this.tokenFile, 0o600).catch(() => {}); } catch { /* ignore */ }
    } catch (err) { if (err?.code !== 'ENOENT') this.warn(`[pixiv-auth] 读取账号 token 文件失败（按未登录处理）：${err?.code || 'parse'}`); }
    try {
      const s = JSON.parse(await fsp.readFile(this.settingsFile, 'utf8'));
      if (s && typeof s === 'object') this.settings = this._normalizeSettings({ ...DEFAULT_SETTINGS, ...s });
    } catch (err) { if (err?.code !== 'ENOENT') this.warn(`[pixiv-auth] 读取 Pixiv 设置失败（使用默认）：${err?.code || 'parse'}`); }
    // 无论设置文件缺失/旧值/损坏：R61.5 起 followSync/firstImportDone 对外始终为 true
    this.settings = this._normalizeSettings({ ...DEFAULT_SETTINGS, ...(this.settings || {}) });
  }

  _normalizeSettings(input) {
    const b = (v, d) => (typeof v === 'boolean' ? v : d);
    const vis = (v, d) => (v === 'public' || v === 'private' ? v : d);
    return {
      // R61.5：订阅始终自动跟账户关注一致——followSync 强制始终开启、firstImportDone 自动为 true（旧字段保留兼容，但不再阻断自动同步）
      followSync: true,
      followVisibility: vis(input.followVisibility, 'private'),
      bookmarkVisibility: vis(input.bookmarkVisibility, 'private'),
      syncBookmarks: b(input.syncBookmarks, true),
      firstImportDone: true,
    };
  }

  async getSettings() { await this.init(); return { ...this.settings }; }
  async updateSettings(patch) { await this.init(); if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('invalid_body', '设置必须是 JSON 对象'); this.settings = this._normalizeSettings({ ...this.settings, ...patch }); await writeJsonAtomic(this.settingsFile, this.settings); return { ...this.settings }; }

  hasCookieFallback() {
    if (envText(this.env, 'PIXIV_COOKIE')) return true;
    const files = [];
    if (envText(this.env, 'PIXIV_CREDENTIALS_FILE')) files.push(path.resolve(envText(this.env, 'PIXIV_CREDENTIALS_FILE')));
    files.push(path.join(this.profileDir, 'pixiv-credentials.json'));
    if (this.baseDataDir) files.push(path.join(this.baseDataDir, 'pixiv-credentials.json'));
    for (const f of files) { try { const parsed = JSON.parse(fs.readFileSync(f, 'utf8')); if (parsed && typeof parsed.cookie === 'string' && parsed.cookie.trim()) return true; } catch { /* ignore */ } }
    return false;
  }

  async status() {
    await this.init();
    const hasCookie = this.hasCookieFallback();
    const oauthReady = Boolean(this.tokens && (this.tokens.accessToken || this.tokens.refreshToken));
    if (oauthReady) {
      const account = this.tokens.userId || this.tokens.name ? { userId: this.tokens.userId, name: this.tokens.name || '', avatarUrl: this.tokens.avatarUrl || null } : undefined;
      return { configured: true, loggedIn: !this.needsRelogin, authMethod: 'oauth', ...(account ? { account } : {}), tokenExpiresAt: this.tokens.tokenExpiresAt ? new Date(this.tokens.tokenExpiresAt).toISOString() : null, hasCookieFallback: hasCookie, needsRelogin: this.needsRelogin === true, ...(this.lastError || this.needsRelogin ? { error: this.needsRelogin ? 'pixiv_relogin_required' : this.lastError } : {}) };
    }
    const cookieOnly = hasCookie;
    return { configured: true, loggedIn: cookieOnly, authMethod: cookieOnly ? 'cookie' : 'none', ...(cookieOnly ? { hasCookieFallback: true, needsRelogin: false, note: 'Cookie 可用于公开/旧 AJAX 浏览；关注/收藏等账号操作需 OAuth 登录' } : { hasCookieFallback: false, needsRelogin: false }) };
  }

  _prunePending() { const now = Date.now(); for (const [state, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(state); }
  loginStart() {
    this._prunePending();
    if (this.pending.size >= 8) { const oldest = [...this.pending.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]; if (oldest) this.pending.delete(oldest[0]); }
    const verifier = randomToken(64); const challenge = sha256b64url(verifier); const state = randomToken(24); const createdAt = Date.now(); const ttlMs = this.loginTtlMs;
    this.pending.set(state, { verifier, createdAt, expiresAt: createdAt + ttlMs });
    const url = `${this.webLoginUrl}?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&client=pixiv-android`;
    return { loginUrl: url, state, expiresInSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) };
  }

  _tokenHeaders() {
    return { 'User-Agent': APP_UA, 'App-OS': 'android', 'App-OS-Version': '11', 'App-Version': '5.0.234', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7', 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': 'https://app-api.pixiv.net/', 'X-Client-Time': new Date().toISOString(), 'X-Client-Hash': crypto.createHash('md5').update(`${new Date().toISOString()}${HASH_SECRET}`).digest('hex') };
  }

  async _tokenPost(form, { mode = 'exchange' } = {}) {
    const body = new URLSearchParams(form).toString();
    let res;
    try { res = await httpRequest(this.tokenUrl, { method: 'POST', headers: this._tokenHeaders(), body, timeoutMs: this.tokenTimeoutMs, maxBytes: 2 * 1024 * 1024 }); }
    catch (err) {
      if (mode === 'refresh') {
        const e = new HttpError(503, 'pixiv_refresh_unavailable', 'Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试');
        e.refreshTransient = true; e.diagnostic = `network_${_safeErrCode(err)}`;
        throw e;
      }
      throw new HttpError(502, 'pixiv_auth_failed', `Pixiv 认证请求失败：${err?.code === 'job_canceled' ? '已取消' : (err?.code || '网络错误')}`);
    }
    const rawText = res.buffer.toString('utf8');
    let json = null; try { json = rawText.trim() ? JSON.parse(rawText) : null; } catch { json = null; }
    const data = json && typeof json === 'object' ? (json.response && typeof json.response === 'object' ? json.response : json) : null;
    if (res.status >= 200 && res.status < 300 && json && data && typeof data.access_token === 'string' && data.access_token) return data;
    if (mode === 'refresh') {
      const text = _collectTokenErrorText(json, rawText);
      if (_isDefinitiveRefreshInvalid(res.status, json, text)) {
        const e = new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录');
        e.definitiveAuthInvalid = true; e.diagnostic = 'oauth_invalid_refresh';
        throw e;
      }
      // 网络/超时/代理/429/5xx/403/HTML 非 JSON/空响应/400 非 invalid_grant 等：可重试，不永久登出。
      const e = new HttpError(503, 'pixiv_refresh_unavailable', 'Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试');
      e.refreshTransient = true; e.httpStatus = res.status; e.diagnostic = `token_http_${res.status}`;
      throw e;
    }
    // exchange（authorization_code）保持既有错误契约：pixiv_auth_failed。
    if (res.status < 200 || res.status >= 300 || !json) {
      const detail = json && typeof json === 'object' ? (json.error || json.message || json.errors?.password || '') : '';
      throw new HttpError(502, 'pixiv_auth_failed', `Pixiv 认证失败（HTTP ${res.status}${detail ? `：${String(detail).slice(0, 120)}` : ''}）`);
    }
    if (!data || !data.access_token) throw new HttpError(502, 'pixiv_auth_failed', 'Pixiv 认证响应缺少 access_token');
    return data;
  }

  async _persistTokenFlags() {
    if (!this.tokens) return;
    try { await writeSecureJson(this.tokenFile, { version: 1, ...this.tokens, needsRelogin: this.needsRelogin === true, invalidRefresh: this.invalidRefresh === true, lastError: this.lastError || null, updatedAt: new Date().toISOString() }, 0o600); }
    catch (err) { this.warn(`[pixiv-auth] 保存 token 状态失败（仅内存）：${err?.code || 'write'}`); }
  }

  async _storeFromTokenResponse(data, { keepRefresh = '' } = {}) {
    const now = Date.now(); const expiresIn = Number(data.expires_in) || 3600;
    const user = data.user && typeof data.user === 'object' ? data.user : {};
    const avatar = user.profile_image_urls?.px_170x170 || user.profile_image_urls?.px_128x128 || user.profile_image_url || null;
    this.tokens = {
      accessToken: String(data.access_token),
      refreshToken: String(data.refresh_token || keepRefresh || this.tokens?.refreshToken || ''),
      userId: user.id !== undefined && user.id !== null ? String(user.id) : (this.tokens?.userId || null),
      name: typeof user.name === 'string' ? user.name : (this.tokens?.name || ''),
      avatarUrl: typeof avatar === 'string' && /^https?:\/\//i.test(avatar) ? avatar : (this.tokens?.avatarUrl || null),
      tokenExpiresAt: now + Math.max(1, expiresIn) * 1000,
    };
    this.needsRelogin = false; this.invalidRefresh = false; this.lastError = null;
    try { await writeSecureJson(this.tokenFile, { version: 1, ...this.tokens, needsRelogin: false, invalidRefresh: false, lastError: null, updatedAt: new Date().toISOString() }, 0o600); }
    catch (err) { this.warn(`[pixiv-auth] 保存 token 失败（仅内存登录）：${err?.code || 'write'}`); }
    return this.tokens;
  }

  _notifyAuthSuccess(reason) { if (typeof this.onAuthSuccess === 'function') { try { const r = this.onAuthSuccess(reason); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* 自动同步触发失败不影响登录响应 */ } } }

  async exchange(body = {}) {
    await this.init();
    let state = typeof body.state === 'string' ? body.state : '';
    let code = '';
    // 请求体直接给 {code} 时先保守解析/清理；没有 body.code 时才从 codeOrUrl 提取 code（body.code 优先）。
    if (typeof body.code === 'string' && body.code.trim()) { const parsedBodyCode = parsePixivCodeOrUrl(body.code.trim()); code = parsedBodyCode.code || ''; }
    const codeOrUrl = typeof body.codeOrUrl === 'string' ? body.codeOrUrl.trim() : '';
    if (codeOrUrl) {
      // R61.4a：兼容 callback URL / pixiv:// / post-redirect 的 return_to 嵌套 / code=... / 裸 code；
      // 从 URL 解析出的 state 仅当请求体没有 state 时兜底（页面始终发送内存中的本次 state；绝不放宽一次性/过期校验）。
      const extracted = parsePixivCodeOrUrl(codeOrUrl);
      if (!code && extracted.code) code = extracted.code;
      if (!state && extracted.state) state = extracted.state;
    }
    if (!state) throw new HttpError(400, 'pixiv_login_state_invalid', '缺少登录 state，请重新发起登录');
    const rec = this.pending.get(state);
    if (!rec) throw new HttpError(400, 'pixiv_login_state_invalid', '登录 state 无效或已使用，请重新登录');
    if (Date.now() > rec.expiresAt) { this.pending.delete(state); throw new HttpError(400, 'pixiv_login_expired', '登录会话已过期，请重新发起登录'); }
    this.pending.delete(state); // 一次性：网络失败/重放均不可复用
    if (!code) throw new HttpError(400, 'pixiv_login_state_invalid', '缺少授权 code');
    const data = await this._tokenPost({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, code_verifier: rec.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI, include_policy: 'true', get_secure_url: 'true' });
    await this._storeFromTokenResponse(data);
    this._notifyAuthSuccess('exchange');
    return this.status();
  }

  async refreshWithToken(refreshToken) {
    const token = String(refreshToken || '').trim(); if (!token) throw badRequest('invalid_body', '缺少 refreshToken');
    try {
      const data = await this._tokenPost({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: token, grant_type: 'refresh_token', include_policy: 'true', get_secure_url: 'true' }, { mode: 'refresh' });
      await this._storeFromTokenResponse(data, { keepRefresh: token });
      this._notifyAuthSuccess('token_fallback');
      return this.status();
    } catch (err) {
      if (err?.definitiveAuthInvalid) {
        const isCurrent = !this.tokens || !this.tokens.refreshToken || this.tokens.refreshToken === token;
        if (isCurrent) { this.needsRelogin = true; this.invalidRefresh = true; this.lastError = 'auth_required'; await this._persistTokenFlags(); }
        throw new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录');
      }
      if (err?.refreshTransient) {
        if (this.tokens && !this.needsRelogin) { this.lastError = 'pixiv_refresh_unavailable'; await this._persistTokenFlags(); }
        throw new HttpError(503, 'pixiv_refresh_unavailable', 'Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试');
      }
      throw err;
    }
  }

  async tokenFallback(body = {}) { await this.init(); return this.refreshWithToken(body.refreshToken || body.refresh_token); }

  async ensureAccessToken() {
    await this.init();
    if (this.needsRelogin) throw new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录（OAuth）');
    if (this.tokens && this.tokens.accessToken && Number(this.tokens.tokenExpiresAt) > Date.now() + this.expiryMarginMs) return this.tokens.accessToken;
    if (!this.tokens || !this.tokens.refreshToken) throw new HttpError(401, 'auth_required', '需要 Pixiv OAuth 登录（旧网页登录态仅用于公开/旧浏览，不支持关注/收藏）');
    if (this._refreshPromise) return this._refreshPromise;
    const promise = (async () => {
      const oldRefresh = this.tokens.refreshToken;
      const delays = this.refreshRetryDelays;
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        if (attempt > 0) await sleep(delays[attempt - 1]);
        try {
          const data = await this._tokenPost({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: oldRefresh, grant_type: 'refresh_token', include_policy: 'true', get_secure_url: 'true' }, { mode: 'refresh' });
          await this._storeFromTokenResponse(data, { keepRefresh: oldRefresh });
          return this.tokens.accessToken;
        } catch (err) {
          if (err?.definitiveAuthInvalid === true) {
            // 仅明确的授权无效（invalid_grant / refresh token expired/revoked/invalid 等）才永久需重登；不重试。
            this.needsRelogin = true; this.invalidRefresh = true; this.lastError = 'auth_required';
            await this._persistTokenFlags();
            throw new HttpError(401, 'auth_required', 'Pixiv 登录已失效，请重新登录（OAuth）');
          }
          // 瞬时/可重试错误：不置 needsRelogin、不持久化 true、保留 tokens/refresh；内部短退避最多再试 delays.length 次。
          if (attempt < delays.length) continue;
          this.needsRelogin = false; this.invalidRefresh = false; this.lastError = 'pixiv_refresh_unavailable';
          await this._persistTokenFlags();
          throw new HttpError(503, 'pixiv_refresh_unavailable', 'Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试');
        }
      }
      this.lastError = 'pixiv_refresh_unavailable';
      throw new HttpError(503, 'pixiv_refresh_unavailable', 'Pixiv 登录续期暂时失败（网络/上游未响应），登录仍有效，将自动重试');
    })();
    this._refreshPromise = promise;
    try { return await promise; } finally { if (this._refreshPromise === promise) this._refreshPromise = null; }
  }

  invalidateAccessToken() { if (this.tokens) this.tokens.tokenExpiresAt = 0; }

  async logout() {
    await this.init();
    this.tokens = null; this.needsRelogin = false; this.invalidRefresh = false; this.lastError = null; this._refreshPromise = null;
    try { await fsp.rm(this.tokenFile, { force: true }); } catch { /* ignore */ }
    if (typeof this.onLogout === 'function') { try { this.onLogout(); } catch { /* ignore */ } }
    return this.status();
  }
}
