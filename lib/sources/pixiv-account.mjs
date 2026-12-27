// R61.2：Pixiv 账号业务层（每 Profile）：关注↔订阅双向、收藏列表/缩略图、喜欢↔收藏同步、失败重试。
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, badRequest, notFound } from '../errors.mjs';
import { writeJsonAtomic } from '../store.mjs';
import { sniffImageExt } from '../subscriptions.mjs';

const USER_ID_RE = /^\d{1,20}$/;
const DEFAULT_TTL = 300000;
const clean = (v) => (typeof v === 'string' ? v.trim() : '');
const stripZeros = (id) => String(id ?? '').replace(/^0+(?=\d)/, '');
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', jpeg: 'image/jpeg' };
function envInt(env, k, d, min, max) { const n = Number.parseInt(env[k], 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; }
function normalizeUrl(raw) { const s = clean(raw); if (!s) return null; try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; } }
function safeErr(err) { return { code: clean(err?.code) || 'favorite_sync_failed', message: String(err?.message || 'Pixiv 收藏同步失败').slice(0, 200) }; }

export class PixivAccountService {
  constructor({ runtime, api, auth, app, subscriptions, adapter, env = process.env, warn = console.warn } = {}) {
    this.runtime = runtime; this.api = api; this.auth = auth; this.app = app; this.subscriptions = subscriptions; this.adapter = adapter; this.env = env; this.warn = typeof warn === 'function' ? warn : console.warn;
    this.profileDir = runtime.profileDir || api.registry.profileDirPath(runtime.profileId);
    this.followingFile = path.join(this.profileDir, 'pixiv-following-cache.json');
    this.bookmarksFile = path.join(this.profileDir, 'pixiv-bookmarks-cache.json');
    this.favoriteFile = path.join(this.profileDir, 'pixiv-favorite-sync.json');
    this.followStateFile = path.join(this.profileDir, 'pixiv-follow-state.json');
    this.thumbsDir = path.join(this.profileDir, 'pixiv-bookmark-thumbs');
    this.ttlMs = envInt(env, 'PIXIV_ACCOUNT_CACHE_TTL_MS', DEFAULT_TTL, 0, 3600000);
    this.favorite = new Map(); this._favoriteLoaded = false; this._favoriteTail = Promise.resolve();
    this._followingDirty = false; this._bookmarksDirty = false;
    this._retryTimers = new Map();
    this._retryDelays = String(env.PIXIV_FAVORITE_RETRY_DELAYS_MS || '3000,15000').split(',').map((x) => Number.parseInt(x, 10)).filter((x) => Number.isFinite(x) && x >= 0).slice(0, 4);
    if (this._retryDelays.length === 0) this._retryDelays = [3000, 15000];
  }

  async init() { await fsp.mkdir(this.profileDir, { recursive: true }); await fsp.mkdir(this.thumbsDir, { recursive: true }); await this.auth.init(); await this._ensureFavoriteLoaded(); }

  _virtualSubId() { return `sub_${crypto.createHash('sha1').update('pixiv-bookmarks-virtual').digest('hex').slice(0, 12)}`; }
  async _readCache(file) { try { const j = JSON.parse(await fsp.readFile(file, 'utf8')); return j && typeof j === 'object' ? j : null; } catch { return null; } }
  _isOAuthReady() { const t = this.auth.tokens; return Boolean(t && (t.accessToken || t.refreshToken) && !this.auth.needsRelogin); }
  async _ownId() { await this.auth.ensureAccessToken(); const id = this.auth.tokens?.userId ? stripZeros(this.auth.tokens.userId) : ''; if (!USER_ID_RE.test(id)) throw new HttpError(401, 'auth_required', 'Pixiv 账号信息缺失，请重新登录（OAuth）'); return id; }

  // ---------------- 关注 ----------------
  async _loadFollowing(refresh = false) {
    await this.auth.init();
    const cache = await this._readCache(this.followingFile);
    const fresh = cache && Number.isFinite(Number(cache.fetchedAt)) && Date.now() - Number(cache.fetchedAt) < this.ttlMs && !this._followingDirty;
    if (!refresh && fresh) return cache;
    if (!this._isOAuthReady()) {
      if (cache) return { ...cache, error: 'auth_required' };
      throw new HttpError(401, 'auth_required', '查看/同步 Pixiv 关注需要 OAuth 登录（旧网页登录态仅用于公开/旧浏览）');
    }
    try {
      const own = await this._ownId();
      const [pub, priv] = [await this.app.following(own, 'public'), await this.app.following(own, 'private')];
      const map = new Map();
      for (const [list, visibility] of [[pub, 'public'], [priv, 'private']]) {
        for (const u of list.items || []) {
          if (!u || typeof u !== 'object') continue;
          const id = stripZeros(u.user_id ?? u.userId ?? u.id);
          if (!USER_ID_RE.test(id) || map.has(id)) continue;
          const avatar = normalizeUrl(u.profile_image_urls?.px_170x170 || u.profile_image_urls?.px_128x128 || u.profile_image_urls?.medium || u.avatarUrl || u.avatar) || null;
          map.set(id, { userId: id, name: clean(u.user_name ?? u.userName ?? u.name) || `Pixiv 用户 ${id}`, avatarUrl: avatar, visibility });
        }
      }
      const next = { fetchedAt: Date.now(), items: [...map.values()], truncated: pub.truncated === true || priv.truncated === true };
      this._followingDirty = false;
      await writeJsonAtomic(this.followingFile, next).catch(() => {});
      return next;
    } catch (err) {
      if (cache) return { ...cache, error: err?.code || 'upstream_error' };
      throw err;
    }
  }

  // ---------------- R61.2a：关注同步基线/受管订阅状态（pixiv-follow-state.json） ----------------
  // 语义：只有 import 选中、followUser 关注、或 baseline 之后新出现的关注（followSync on）才属于 follow-managed；
  // 手工添加的订阅不在 managedTargets，永不因关注同步停用/启用（显式 unfollow 例外）。GET following 只读无副作用。
  async _loadFollowState() {
    const empty = { baselineInitialized: false, knownFollowingIds: [], managedTargets: [] };
    try {
      const raw = await fsp.readFile(this.followStateFile, 'utf8');
      let j = null; try { j = JSON.parse(raw); } catch { j = null; }
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('bad shape');
      const arr = (v) => Array.isArray(v) ? [...new Set(v.map((x) => stripZeros(String(x ?? ''))).filter((x) => USER_ID_RE.test(x)))] : [];
      return { baselineInitialized: j.baselineInitialized === true, knownFollowingIds: arr(j.knownFollowingIds), managedTargets: arr(j.managedTargets) };
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.warn(`[pixiv-account] 关注同步状态文件缺失/损坏，按保守空状态处理（不自动新增/不停用）`);
        try { await fsp.rename(this.followStateFile, `${this.followStateFile}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      }
      return empty;
    }
  }
  async _saveFollowState(st) {
    try { await writeJsonAtomic(this.followStateFile, { version: 1, baselineInitialized: st.baselineInitialized === true, knownFollowingIds: [...new Set(st.knownFollowingIds || [])], managedTargets: [...new Set(st.managedTargets || [])], updatedAt: new Date().toISOString() }); }
    catch (err) { this.warn(`[pixiv-account] 写关注同步状态失败（不影响本次内存状态）：${err?.code || err?.message}`); }
  }
  _followIdSet(items) { return new Set((items || []).map((u) => stripZeros(String(u?.userId ?? u?.user_id ?? u?.id ?? ''))).filter((x) => USER_ID_RE.test(x))); }

  async _reconcileFollowing(raw) {
    // 注意：此函数只由 POST /following/sync 调用（GET following 不再调用，无副作用）
    const settings = await this.auth.getSettings();
    const st = await this._loadFollowState();
    if (raw.truncated === true) {
      this.warn('[pixiv-account] following 列表分页被截断(truncated)，保守处理：不自动新增/不停用/不更新已知集合');
      return { created: 0, disabled: 0, enabled: 0, unchanged: 0, truncated: true };
    }
    const currentIds = [...this._followIdSet(raw.items)];
    const currentSet = new Set(currentIds);
    const byId = new Map((raw.items || []).map((u) => [stripZeros(String(u.userId)), u]));
    // 旧状态迁移：无基线但 firstImportDone=true → 以当前 following 作为 known 基线，managedTargets 为空，保守不改任何订阅
    if (!st.baselineInitialized) {
      if (settings.firstImportDone !== true) return { created: 0, disabled: 0, enabled: 0, unchanged: 0 };
      st.baselineInitialized = true; st.knownFollowingIds = currentIds; st.managedTargets = [];
      await this._saveFollowState(st);
      this.warn('[pixiv-account] 旧状态迁移：初始化 knownFollowingIds 基线（当前关注），managedTargets 为空，不自动新增/不停用订阅');
      return { created: 0, disabled: 0, enabled: 0, unchanged: 0, migrated: true };
    }
    const knownSet = new Set(st.knownFollowingIds);
    const newIds = currentIds.filter((id) => !knownSet.has(id));
    const managed = new Set(st.managedTargets);
    const subs = this.subscriptions._subs().filter((s) => s && s.source === 'pixiv' && !s.virtualBookmarks);
    const byTarget = new Map(subs.map((s) => [String(s.target), s]));
    let created = 0; let disabled = 0; let enabled = 0; let unchanged = 0;
    // 1) 仅 baseline 之后新出现的关注：followSync=true 时自动创建/启用；followSync=false 不创建（但仍纳入 known，之后打开也不会补）
    for (const id of newIds) {
      const u = byId.get(id);
      if (!u) continue;
      const existing = byTarget.get(id);
      if (settings.followSync !== true) { unchanged += 1; continue; /* 关闭自动关注：不创建/不启用/不纳管；known 仍在末尾更新，之后打开也不补 */ }
      if (existing) {
        // 手工订阅（不在 managed 且非曾经的 followState=unfollowed）永不自动纳管/启用；
        // 受管订阅或曾因取关被停用的 follow-managed 订阅（followState=unfollowed）再次关注时自动恢复启用。
        if (managed.has(id) || existing.followState === 'unfollowed') {
          managed.add(id);
          if (existing.enabled === false || existing.followState === 'unfollowed') { await this.subscriptions.setPixivFollowState(id, true, 'following'); enabled += 1; } else unchanged += 1;
        } else { unchanged += 1; }
        continue;
      }
      try {
        const r = await this.subscriptions.ensurePixivSubscription(u, { enable: true });
        managed.add(id);
        if (r.created) created += 1; else if (r.enabledChanged) enabled += 1; else unchanged += 1;
      } catch (err) { this.warn(`[pixiv-account] 新关注自动订阅失败（${id}）：${err?.code || err?.message}`); }
    }
    // 2) 受管目标对账：当前仍关注且受管订阅被停用 → 重新启用；已不在关注 → 停用（保留订阅/文件/缓存）
    for (const id of [...managed]) {
      // 取最新订阅状态（新关注分支可能刚把 disabled 订阅恢复启用，避免用旧快照重复计数/重复写）
      const sub = this.subscriptions._findSub(byTarget.get(id)?.id || '') || this.subscriptions._findSub(this.subscriptions._subs().find((s) => s && s.source === 'pixiv' && !s.virtualBookmarks && String(s.target) === id)?.id || '') || null;
      if (!sub) continue; // 用户手动删了订阅：忽略，等该 target 将来再次新关注时再创建
      if (!currentSet.has(id)) {
        if (sub.enabled !== false || sub.followState !== 'unfollowed') { await this.subscriptions.setPixivFollowState(id, false, 'unfollowed'); disabled += 1; } else unchanged += 1;
      } else if (sub.enabled === false || sub.followState === 'unfollowed') {
        await this.subscriptions.setPixivFollowState(id, true, 'following'); enabled += 1;
      } else unchanged += 1;
    }
    // 3) 更新已知集合 & 受管集合并持久化（手工订阅从不加入 managedTargets）
    st.baselineInitialized = true; st.knownFollowingIds = currentIds; st.managedTargets = [...managed];
    await this._saveFollowState(st);
    return { created, disabled, enabled, unchanged };
  }

  async listFollowing({ refresh = false } = {}) {
    // R61.2a：GET following 只读（绝不调用 reconcile，不创建/停用订阅、不改关注状态）；仅返回缓存/最新列表 + 真实订阅状态
    const raw = await this._loadFollowing(refresh === true);
    const subs = this.subscriptions._subs().filter((s) => s && s.source === 'pixiv' && !s.virtualBookmarks);
    const byTarget = new Map(subs.map((s) => [String(s.target), s]));
    const items = (raw.items || []).map((u) => {
      const sub = byTarget.get(String(u.userId));
      return { ...u, subscribed: Boolean(sub), subscriptionId: sub?.id || null, subscriptionEnabled: sub ? sub.enabled !== false : null, followState: sub ? (sub.followState || 'following') : 'following', lastSyncAt: sub?.lastSyncAt || null };
    });
    return { items, count: items.length, lastSyncAt: Number.isFinite(Number(raw.fetchedAt)) ? new Date(Number(raw.fetchedAt)).toISOString() : null, source: 'pixiv', ...(raw.error ? { error: raw.error } : {}), ...(raw.truncated ? { truncated: true } : {}) };
  }

  async importFollowing(body = {}) {
    const all = body.all === true; const ids = Array.isArray(body.userIds) ? body.userIds.map((x) => String(x)) : null;
    if (!all && (!ids || ids.length === 0)) throw badRequest('invalid_body', '需要 userIds 数组或 all:true');
    const raw = await this._loadFollowing(true);
    if (raw.error) throw new HttpError(401, 'auth_required', '导入关注需要 OAuth 登录');
    if (raw.truncated === true) throw new HttpError(502, 'upstream_truncated', 'Pixiv 关注列表未完整拉取（分页截断），暂不能初始化关注基线，请稍后重试');
    const byId = new Map((raw.items || []).map((u) => [String(u.userId), u]));
    const selected = all ? [...byId.values()] : ids.map((id) => stripZeros(id));
    if (!all) { const bad = selected.filter((id) => !byId.has(id)); if (bad.length > 0) throw badRequest('invalid_user_ids', `以下用户不在当前 Pixiv 关注列表中：${bad.slice(0, 10).join(', ')}`); }
    let created = 0; let skipped = 0; let enabled = 0; const subscriptions = [];
    const st = await this._loadFollowState();
    const currentIds = [...this._followIdSet(raw.items)];
    const managed = new Set(st.managedTargets);
    for (const u of (all ? selected : selected.map((id) => byId.get(id)))) {
      const r = await this.subscriptions.ensurePixivSubscription(u, { enable: true });
      managed.add(String(u.userId));
      if (r.created) created += 1; else if (r.enabledChanged) enabled += 1; else skipped += 1;
      if (r.subscription) subscriptions.push(r.subscription);
    }
    const settings = await this.auth.updateSettings({ firstImportDone: true });
    // 首次 import（或之前未初始化）时把当前全部 following IDs 设为 known 基线：未勾选的历史关注永不因 followSync 自动订阅
    if (!st.baselineInitialized) { st.baselineInitialized = true; st.knownFollowingIds = currentIds; }
    else { // 已有基线：known 更新为当前全部 following IDs（移除已取关的旧 ID，当前未选用户保持已知）
      st.knownFollowingIds = currentIds;
    }
    st.managedTargets = [...managed];
    await this._saveFollowState(st);
    return { created, skipped, enabled, subscriptions, settings: { ...settings } };
  }

  async syncFollowing() {
    const raw = await this._loadFollowing(true);
    if (raw.error) throw new HttpError(401, 'auth_required', '同步 Pixiv 关注需要 OAuth 登录');
    const rec = await this._reconcileFollowing(raw);
    const listed = await this.listFollowing({ refresh: false });
    return { created: rec.created, disabled: rec.disabled, enabled: rec.enabled, unchanged: rec.unchanged, ...(rec.truncated ? { truncated: true } : {}), items: listed.items, count: listed.count, lastSyncAt: listed.lastSyncAt, source: 'pixiv', ...(listed.error ? { error: listed.error } : {}) };
  }

  async _followingUserInfo(userId) {
    try { const raw = await this._readCache(this.followingFile); const u = (raw?.items || []).find((x) => String(x.userId) === String(userId)); if (u) return u; } catch { /* ignore */ }
    try { const u = await this.adapter.resolveUser({ userId: String(userId) }); return { userId: String(userId), name: u.name, avatarUrl: u.avatar || null }; } catch { return { userId: String(userId), name: `Pixiv 用户 ${userId}`, avatarUrl: null }; }
  }

  async followUser(rawUserId, body = {}) {
    const userId = stripZeros(rawUserId); if (!USER_ID_RE.test(userId)) throw badRequest('invalid_user_id', '非法 Pixiv 用户 ID');
    const settings = await this.auth.getSettings();
    const visibility = body && (body.visibility === 'public' || body.visibility === 'private') ? body.visibility : settings.followVisibility;
    const own = await this._ownId();
    await this.app.followUser(own, userId, visibility);
    const info = await this._followingUserInfo(userId);
    const r = await this.subscriptions.ensurePixivSubscription(info, { enable: true });
    // 显式关注：确保订阅启用 + 加入 managedTargets + 加入 known（避免下次 sync 当新关注重复处理）
    const st = await this._loadFollowState();
    if (!st.baselineInitialized) st.baselineInitialized = true;
    const managed = new Set(st.managedTargets); managed.add(userId);
    const known = new Set(st.knownFollowingIds); known.add(userId);
    st.managedTargets = [...managed]; st.knownFollowingIds = [...known];
    await this._saveFollowState(st);
    this._followingDirty = true;
    return { following: true, subscribed: true, subscriptionId: r.subscription?.id || null, userId, visibility, created: r.created === true };
  }

  async unfollowUser(rawUserId) {
    const userId = stripZeros(rawUserId); if (!USER_ID_RE.test(userId)) throw badRequest('invalid_user_id', '非法 Pixiv 用户 ID');
    const own = await this._ownId();
    await this.app.unfollowUser(own, userId);
    // 显式取关可停用既有订阅（包括手工订阅）；从 managed/known 移除：以后再次关注视为新关注，followSync on 时自动恢复订阅
    const r = await this.subscriptions.setPixivFollowState(userId, false, 'unfollowed');
    const st = await this._loadFollowState();
    st.knownFollowingIds = (st.knownFollowingIds || []).filter((id) => id !== userId);
    st.managedTargets = (st.managedTargets || []).filter((id) => id !== userId);
    await this._saveFollowState(st);
    this._followingDirty = true;
    return { following: false, subscribed: false, subscriptionId: r.subscription?.id || null, userId };
  }

  // ---------------- 收藏列表 ----------------
  _normalizeBookmark(illust, visibility) {
    if (!illust || typeof illust !== 'object') return null;
    const id = stripZeros(illust.id ?? illust.illustId ?? illust.illust_id);
    if (!USER_ID_RE.test(id)) return null;
    const urls = illust.image_urls && typeof illust.image_urls === 'object' ? illust.image_urls : {};
    const user = illust.user && typeof illust.user === 'object' ? illust.user : {};
    const pageCount = Number(illust.page_count ?? illust.pageCount);
    const illustType = Number.isFinite(Number(illust.illust_type)) ? Number(illust.illust_type) : (Number.isFinite(Number(illust.illustType)) ? Number(illust.illustType) : (illust.type === 'manga' ? 1 : 0));
    const xRestrict = Number(illust.x_restrict ?? illust.xRestrict ?? 0) || 0;
    const upstreamThumb = normalizeUrl(urls.px_128x128 || urls.px_480mw || urls.small || urls.medium || urls.large || urls.original);
    return { illustId: id, title: clean(illust.title) || `作品 ${id}`, author: clean(user.name) || null, authorId: user.id !== undefined && user.id !== null ? String(user.id) : null, pageCount: Number.isFinite(pageCount) && pageCount > 0 ? Math.trunc(pageCount) : null, illustType, isR18: xRestrict > 0, xRestrict, bookmarked: true, visibility, bookmarkedAt: illust.bookmarkData?.created_at || illust.bookmarkData?.createdAt || null, _upstreamThumb: upstreamThumb, _types: Array.isArray(illust.tags) ? illust.tags.map((t) => clean(typeof t === 'string' ? t : t?.tag)).filter(Boolean).slice(0, 20) : [] };
  }

  async _loadBookmarks(refresh = false) {
    await this.auth.init();
    const cache = await this._readCache(this.bookmarksFile);
    const fresh = cache && Number.isFinite(Number(cache.fetchedAt)) && Date.now() - Number(cache.fetchedAt) < this.ttlMs && !this._bookmarksDirty;
    if (!refresh && fresh) return cache;
    if (!this._isOAuthReady()) { if (cache) return { ...cache, error: 'auth_required' }; throw new HttpError(401, 'auth_required', '查看 Pixiv 收藏需要 OAuth 登录'); }
    try {
      const own = await this._ownId();
      const map = new Map(); let truncated = false;
      for (const [restrict, visibility] of [['public', 'public'], ['private', 'private']]) {
        for (const kind of ['illust', 'manga']) {
          let res;
          try { res = await this.app.bookmarks(own, restrict, kind); } catch (err) { if (kind === 'manga' && (err?.code === 'upstream_not_found' || err?.code === 'upstream_bad_response')) continue; throw err; }
          if (res.truncated) truncated = true;
          for (const raw of res.items || []) { const item = this._normalizeBookmark(raw, visibility); if (item && !map.has(item.illustId)) map.set(item.illustId, item); }
        }
      }
      const next = { fetchedAt: Date.now(), items: [...map.values()], truncated };
      this._bookmarksDirty = false;
      await writeJsonAtomic(this.bookmarksFile, next).catch(() => {});
      // R61.3：收藏刷新对账（书签远端为权威；本地已保存作品永不因站内取消而删除）
      // - 远端仍书签：清掉 stale 的 local_only/removed/skipped/failed-add 状态回写 synced（保留 delete pending/failed 供重试）
      // - 本地已保存但不在远端书签：回写 favoriteSync local_only（failed-add 保留 failed 供手动重试；删除中的 pending/failed 保留）
      try {
        await this._ensureFavoriteLoaded();
        const bookmarkedMap = new Map([...map.values()].map((x) => [String(x.illustId), x]));
        const byId = bookmarkedMap;
        for (const [id, bm] of byId) {
          const key = `pixiv:${id}`; const prev = this.favorite.get(key);
          if (!prev) continue;
          if (prev.action === 'delete' && (prev.state === 'pending' || prev.state === 'failed')) continue;
          if (prev.state !== 'synced' || prev.action !== 'add') await this._setFavorite(key, { state: 'synced', action: 'add', visibility: bm?.visibility || 'private', error: null });
        }
        for (const [wid] of this.runtime.state.wallpapers) {
          if (!String(wid).startsWith('pixiv:')) continue;
          const id = String(wid).slice(6); const key = `pixiv:${id}`; const prev = this.favorite.get(key);
          if (prev && prev.action === 'delete' && (prev.state === 'pending' || prev.state === 'failed')) continue;
          if (byId.has(id)) {
            if (!prev || prev.state !== 'synced' || prev.action !== 'add') await this._setFavorite(key, { state: 'synced', action: 'add', visibility: byId.get(id)?.visibility || 'private', error: null });
            continue;
          }
          if (prev && prev.action === 'add' && prev.state === 'failed') continue; // 保留可重试 add 的 failed 状态
          if (!prev || prev.state !== 'local_only' || prev.action !== 'add') await this._setFavorite(key, { state: 'local_only', action: 'add', visibility: prev?.visibility || null, error: null });
        }
      } catch { /* 对账失败不影响收藏列表 */ }
      return next;
    } catch (err) { if (cache) return { ...cache, error: err?.code || 'upstream_error' }; throw err; }
  }

  _thumbUrl(illustId, isR18) { const q = new URLSearchParams(); if (isR18) q.set('includeR18', '1'); q.set('profile', this.runtime.profileId); return `/api/sources/pixiv/bookmarks/illusts/${encodeURIComponent(illustId)}/thumb?${q.toString()}`; }

  /** R61.3：读取本地已保存 Work 的 work.json（服务端内部元数据；含 title/author/authorId/xRestrict/illustType/cover 等） */
  async _readLocalWorkMeta(work) {
    const out = { title: clean(work?.title || work?.name) || null, author: clean(work?.author) || null, authorId: clean(work?.authorId) || null, pageCount: Number(work?.pageCount) || 0, illustType: 0, isR18: false, tags: [], savedAt: work?.mtime || null, coverAbs: null };
    try {
      if (!work || !work.relPath || !work.rootId) return out;
      const roots = this.runtime.store?.config?.roots || [];
      const root = roots.find((r) => r.id === work.rootId);
      if (!root || !root.path) return out;
      // scanner Work.relPath 指向 work.json 文件（如 works/pixiv_9002/work.json）；也兼容直接给目录
      const relAbs = path.resolve(root.path, String(work.relPath));
      const metaPath = path.basename(relAbs) === 'work.json' ? relAbs : path.join(relAbs, 'work.json');
      const dir = path.dirname(metaPath);
      const metaRaw = await fsp.readFile(metaPath, 'utf8');
      const meta = JSON.parse(metaRaw);
      if (meta && typeof meta === 'object') {
        if (clean(meta.title)) out.title = clean(meta.title);
        if (clean(meta.author)) out.author = clean(meta.author);
        if (clean(meta.authorId)) out.authorId = clean(meta.authorId);
        const pc = Number(meta.pageCount); if (Number.isFinite(pc) && pc > 0) out.pageCount = Math.trunc(pc);
        const it = Number(meta.illustType); if (Number.isFinite(it)) out.illustType = it;
        const xr = Number(meta.xRestrict); out.isR18 = (Number.isFinite(xr) && xr > 0) || meta.nsfw === true || meta.r18 === true;
        if (Array.isArray(meta.tags)) out.tags = meta.tags.map((x) => clean(typeof x === 'string' ? x : x?.tag || x?.name)).filter(Boolean).slice(0, 20);
        if (clean(meta.savedAt)) out.savedAt = clean(meta.savedAt); else if (clean(meta.createdAt)) out.savedAt = clean(meta.createdAt);
        const cover = clean(meta.cover) || (Array.isArray(meta.pages) && meta.pages[0] ? clean(meta.pages[0].file) : '');
        if (cover && !cover.includes('/') && !cover.includes('\\') && cover !== '.' && cover !== '..') out.coverAbs = path.join(dir, cover);
      }
    } catch { /* work.json 缺失/损坏：回退 Work 索引元数据，不阻断列表 */ }
    return out;
  }

  async _savedLocalPixivEntries() {
    const out = [];
    for (const [wid, w] of this.runtime.state.wallpapers) {
      if (!w || w.type !== 'Work' || !String(wid).startsWith('pixiv:')) continue;
      const id = stripZeros(String(w.sourceId ?? String(wid).slice(6)));
      if (!USER_ID_RE.test(id)) continue;
      const meta = await this._readLocalWorkMeta(w);
      out.push({ id, work: w, meta });
    }
    return out;
  }

  _localOnlyFavoriteView(fav) {
    // failed(add) 保留 failed/error 语义（可手动重试）；其余本地已保存但远端无书签 → local_only
    if (fav && fav.action === 'add' && fav.state === 'failed') return this._publicFavorite(fav);
    const visibility = fav && typeof fav === 'object' ? (fav.visibility || null) : null;
    return { state: 'local_only', action: 'add', visibility, updatedAt: fav?.updatedAt || null, ...(fav?.error ? { error: { code: fav.error.code || 'favorite_sync_failed', message: fav.error.message || 'Pixiv 收藏同步失败' } } : {}) };
  }

  async bookmarksList({ refresh = false, page = 1, size = 50, cursor = null } = {}) {
    const raw = await this._loadBookmarks(refresh === true);
    try { await this.api.ensureScanned(this.runtime); } catch { /* ignore */ }
    const p = Math.max(1, Number.parseInt(page, 10) || 1); const sz = Math.min(200, Math.max(1, Number.parseInt(size, 10) || 50));
    const offset = cursor !== null && cursor !== '' && Number.isFinite(Number(cursor)) ? Math.max(0, Number.parseInt(cursor, 10)) : (p - 1) * sz;
    const bookmarkItems = (raw.items || []).map((it) => {
      const filtered = { illustId: it.illustId, title: it.title, author: it.author, authorId: it.authorId, pageCount: it.pageCount, illustType: it.illustType, isR18: it.isR18 === true, tags: it._types || [], bookmarked: true, visibility: it.visibility, bookmarkedAt: it.bookmarkedAt || null, localOnly: false };
      const workId = `pixiv:${it.illustId}`;
      const saved = this.runtime.state.wallpapers.has(workId);
      const fav = this.favorite.get(workId) || null;
      let isBookmarked = true;
      if (fav && !(fav.state === 'synced' || fav.state === 'pending') && !(fav.action === 'delete' && (fav.state === 'pending' || fav.state === 'failed'))) isBookmarked = true; // 远端书签列表为准（重收藏后 stale 状态已由刷新回写）
      if (fav && fav.action === 'delete' && (fav.state === 'pending' || fav.state === 'failed') && !saved) isBookmarked = false; // 本地已删、远端取消收藏重试中/失败：仍可重试
      const prop = { id: workId, source: 'pixiv', sourceId: it.illustId, title: it.title, author: it.author, authorId: it.authorId, pageCount: it.pageCount || 0, isR18: it.isR18 === true, thumbUrl: this._thumbUrl(it.illustId, it.isR18 === true), sourceUrl: `https://www.pixiv.net/artworks/${it.illustId}`, requiredAuth: it.isR18 === true, virtual: true, virtualSubscriptionId: this._virtualSubId(), saved, inLibrary: saved, saveState: saved ? 'saved' : 'not_saved', progress: null, favoriteSync: fav ? this._publicFavorite(fav) : null, isBookmarked };
      return { ...filtered, ...prop };
    });
    // R61.3：合并本地已保存（未在远端当前书签中）的 Pixiv 作品为“仅本地保留”条目（稳定追加在书签条目之后，按 savedAt 降序、illustId 升序）
    const bookmarkedIds = new Set(bookmarkItems.map((x) => String(x.illustId)));
    const localOnlyAllowed = !raw.error && raw.truncated !== true;
    const localEntries = [];
    for (const { id, work, meta } of await this._savedLocalPixivEntries()) {
      if (bookmarkedIds.has(id)) continue;
      const workId = `pixiv:${id}`; const fav = this.favorite.get(workId) || null;
      const knownLocalOnly = fav && fav.action !== 'delete' && fav.state === 'local_only';
      const retryableAddFailed = fav && fav.action === 'add' && fav.state === 'failed';
      if (!localOnlyAllowed && !knownLocalOnly) continue; // 书签刷新失败/截断：只展示已知 local_only，避免误判其它已保存作品
      const item = {
        illustId: id, title: meta.title || clean(work.title || work.name) || `作品 ${id}`, author: meta.author || work.author || null, authorId: meta.authorId || work.authorId || null,
        pageCount: meta.pageCount || Number(work.pageCount) || 0, illustType: meta.illustType || 0, isR18: meta.isR18 === true, tags: meta.tags || [],
        bookmarked: false, visibility: null, bookmarkedAt: null, localOnly: true,
        id: workId, source: 'pixiv', sourceId: id, thumbUrl: this._thumbUrl(id, meta.isR18 === true), sourceUrl: `https://www.pixiv.net/artworks/${id}`, requiredAuth: meta.isR18 === true,
        virtual: true, virtualSubscriptionId: this._virtualSubId(), saved: true, inLibrary: true, saveState: 'saved', progress: null,
        isBookmarked: false, favoriteSync: this._localOnlyFavoriteView(fav), localOnlySavedAt: meta.savedAt || null,
      };
      localEntries.push({ item, savedAt: meta.savedAt || '', id, retryableAddFailed: !!retryableAddFailed });
    }
    localEntries.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)) || String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));
    const all = [...bookmarkItems, ...localEntries.map((x) => x.item)];
    const items = all.slice(offset, offset + sz);
    return { items, total: all.length, bookmarkedCount: bookmarkItems.length, localOnlyCount: localEntries.length, page: p, size: sz, offset, nextCursor: offset + items.length < all.length ? String(offset + items.length) : null, hasMore: offset + items.length < all.length, lastSyncAt: Number.isFinite(Number(raw.fetchedAt)) ? new Date(Number(raw.fetchedAt)).toISOString() : null, source: 'pixiv', ...(raw.error ? { error: raw.error } : {}), ...(raw.truncated ? { truncated: true } : {}), virtualSubscriptionId: this._virtualSubId() };
  }

  async getBookmarkThumb(rawIllustId, { includeR18 = false } = {}) {
    const id = stripZeros(rawIllustId); if (!USER_ID_RE.test(id)) throw badRequest('invalid_illust_id', '非法作品 ID');
    try { await this.api.ensureScanned(this.runtime); } catch { /* ignore */ }
    let raw = await this._readCache(this.bookmarksFile);
    let item = raw?.items?.find((x) => String(x.illustId) === id);
    if (!item || (Number.isFinite(Number(raw.fetchedAt)) && Date.now() - Number(raw.fetchedAt) >= this.ttlMs) || this._bookmarksDirty) {
      try { raw = await this._loadBookmarks(false); item = raw?.items?.find((x) => String(x.illustId) === id); } catch { /* use cached if present */ }
    }
    const savedWork = this.runtime.state.wallpapers.get(`pixiv:${id}`);
    const localMeta = savedWork && savedWork.type === 'Work' ? await this._readLocalWorkMeta(savedWork) : null;
    const isR18 = item ? item.isR18 === true : Boolean(localMeta?.isR18);
    if (isR18 && !includeR18) throw new HttpError(403, 'r18_not_allowed', 'R-18 收藏缩略图需显式允许（includeR18=1）');
    if (!item && !localMeta) throw notFound('bookmark_not_found', `Pixiv 收藏中没有作品 ${id}`);
    const maxBytes = 20 * 1024 * 1024;
    const cacheFile = path.join(this.thumbsDir, `${id}.bin`);
    try { const st = await fsp.stat(cacheFile); if (st.isFile() && st.size > 0 && st.size <= maxBytes) { const buffer = await fsp.readFile(cacheFile); const ext = sniffImageExt(buffer); if (ext) return { buffer, contentType: MIME[ext] || 'application/octet-stream' }; } await fsp.rm(cacheFile, { force: true }).catch(() => {}); } catch { /* miss */ }
    // R61.3：远端书签已无此作品（或从未同步）但本地仍保存 → 用本地封面作为预览（R18 门控已在上方执行）
    if (localMeta?.coverAbs) {
      try {
        const st = await fsp.stat(localMeta.coverAbs);
        if (st.isFile() && st.size > 0 && st.size <= maxBytes) {
          const buffer = await fsp.readFile(localMeta.coverAbs);
          const ext = sniffImageExt(buffer);
          if (!ext) throw new HttpError(502, 'upstream_bad_response', '本地作品封面不是受支持的图片格式');
          await fsp.mkdir(this.thumbsDir, { recursive: true }).catch(() => {});
          try { await fsp.writeFile(cacheFile, buffer); } catch { /* cache write failure non-fatal */ }
          return { buffer, contentType: MIME[ext] || 'application/octet-stream' };
        }
      } catch (err) { if (err instanceof HttpError) throw err; /* 本地封面不可读：继续尝试远端书签缩略图 */ }
    }
    if (!item?._upstreamThumb) throw notFound('thumbnail_unavailable', '该收藏作品没有可用缩略图');
    const { buffer } = await this.adapter.downloadBinary(item._upstreamThumb, { maxBytes: 5 * 1024 * 1024 });
    const ext = sniffImageExt(buffer); if (!ext) throw new HttpError(502, 'upstream_bad_response', '收藏缩略图不是受支持的图片格式');
    await fsp.mkdir(this.thumbsDir, { recursive: true }).catch(() => {});
    try { await fsp.writeFile(cacheFile, buffer); } catch { /* cache write failure non-fatal */ }
    return { buffer, contentType: MIME[ext] || 'application/octet-stream' };
  }

  // ---------------- 喜欢 ↔ Pixiv 收藏同步 ----------------
  async _ensureFavoriteLoaded() {
    if (this._favoriteLoaded) return;
    this._favoriteLoaded = true;
    try { const j = JSON.parse(await fsp.readFile(this.favoriteFile, 'utf8')); if (j && typeof j === 'object' && j.items && typeof j.items === 'object') for (const [k, v] of Object.entries(j.items)) if (v && typeof v === 'object') this.favorite.set(k, v); } catch (err) { if (err?.code !== 'ENOENT') this.warn('[pixiv-account] 收藏同步状态文件损坏，按空处理'); }
  }
  _writeFavoriteMap() { this._favoriteTail = this._favoriteTail.then(() => writeJsonAtomic(this.favoriteFile, { version: 1, updatedAt: new Date().toISOString(), items: Object.fromEntries(this.favorite) }).catch((err) => this.warn(`[pixiv-account] 写收藏同步状态失败：${err?.code || err?.message}`))); return this._favoriteTail; }
  _publicFavorite(f) { if (!f) return null; const out = { state: f.state, action: f.action || 'add', visibility: f.visibility || null, updatedAt: f.updatedAt || null }; if (f.error) out.error = { code: f.error.code || 'favorite_sync_failed', message: f.error.message || 'Pixiv 收藏同步失败' }; if (f.keptBookmark) out.keptBookmark = true; return out; }
  async _setFavorite(key, patch) { await this._ensureFavoriteLoaded(); const prev = this.favorite.get(key) || {}; const next = { ...prev, ...patch, updatedAt: new Date().toISOString() }; this.favorite.set(key, next); await this._writeFavoriteMap(); return next; }

  decorateWork(source, sourceId) {
    if (source !== 'pixiv') return null;
    const key = `pixiv:${stripZeros(sourceId)}`; const fav = this.favorite.get(key) || null;
    let isBookmarked = null;
    if (fav) { if (fav.state === 'synced' || fav.state === 'pending') isBookmarked = fav.action !== 'delete'; else if (fav.state === 'local_only') isBookmarked = false; else if (fav.state === 'removed' || fav.state === 'skipped') isBookmarked = fav.action === 'delete' ? false : null; else if (fav.state === 'failed' && fav.action === 'delete') isBookmarked = null; }
    return { isBookmarked, favoriteSync: this._publicFavorite(fav), ...(fav?.error && fav.state === 'failed' ? { favoriteSyncError: { ...fav.error } } : {}) };
  }

  async prepareFavoriteSync(job) {
    if (!job || job.source !== 'pixiv') return null;
    const settings = await this.auth.getSettings();
    if (!settings.syncBookmarks) return { state: 'skipped', action: 'add', visibility: null, updatedAt: new Date().toISOString() };
    return { state: 'pending', action: 'add', visibility: settings.bookmarkVisibility, updatedAt: new Date().toISOString() };
  }

  async _performAdd(key, illustId, visibility) {
    try { await this.app.bookmarkAdd(illustId, visibility || 'private'); await this._setFavorite(key, { state: 'synced', action: 'add', visibility, error: null }); this._bookmarksDirty = true; this._clearRetry(key); return this.favorite.get(key); }
    catch (err) { const e = safeErr(err); await this._setFavorite(key, { state: e.code === 'auth_required' ? 'failed' : 'pending', action: 'add', visibility, error: e }); return { ...this.favorite.get(key), _retryable: e.code !== 'auth_required' }; }
  }
  async _performDelete(key, illustId) {
    try { await this.app.bookmarkDelete(illustId); await this._setFavorite(key, { state: 'removed', action: 'delete', error: null }); this._bookmarksDirty = true; const raw = await this._readCache(this.bookmarksFile); if (raw?.items) { raw.items = raw.items.filter((x) => String(x.illustId) !== String(illustId)); raw.fetchedAt = Date.now(); await writeJsonAtomic(this.bookmarksFile, raw).catch(() => {}); } this._clearRetry(key); return this.favorite.get(key); }
    catch (err) { const e = safeErr(err); await this._setFavorite(key, { state: e.code === 'auth_required' ? 'failed' : 'pending', action: 'delete', error: e }); return { ...this.favorite.get(key), _retryable: e.code !== 'auth_required' }; }
  }

  _clearRetry(key) { const t = this._retryTimers.get(key); if (t) { clearTimeout(t); this._retryTimers.delete(key); } }
  _scheduleRetry(key, illustId, action, attempt = 0) {
    if (attempt >= this._retryDelays.length) return;
    if (this._retryTimers.has(key)) return;
    const delay = this._retryDelays[attempt];
    const timer = setTimeout(async () => {
      this._retryTimers.delete(key);
      const fav = this.favorite.get(key); if (!fav || fav.state === 'synced' || fav.state === 'removed') return;
      await this._setFavorite(key, { state: 'pending', action, error: fav.error || null });
      const res = await this._performWithLock(key, illustId, action, fav.visibility);
      if (res && res.state !== 'synced' && res.state !== 'removed' && res._retryable) this._scheduleRetry(key, illustId, action, attempt + 1);
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this._retryTimers.set(key, timer);
  }
  async _performWithLock(key, illustId, action, visibility) {
    const res = action === 'delete' ? await this._performDelete(key, illustId) : await this._performAdd(key, illustId, visibility);
    if (res && res._retryable) {
      // 后台有限重试期间对外标 pending（最终失败才 failed）
      if (res.state === 'pending') { const attempt = this._retryDelays.length; /* just mark pending */ }
      return res;
    }
    if (res && res.state === 'failed' && !res._retryable) this._clearRetry(key);
    return res;
  }

  async commitFavoriteSync(job) {
    if (!job || job.source !== 'pixiv') return;
    const settings = await this.auth.getSettings();
    const sourceId = stripZeros(job.sourceId); const key = `pixiv:${sourceId}`;
    if (!settings.syncBookmarks) { await this._setFavorite(key, { state: 'skipped', action: 'add', visibility: null, error: null }); this._bookmarksDirty = true; return; }
    const visibility = settings.bookmarkVisibility;
    try {
      await this.app.bookmarkAdd(sourceId, visibility);
      await this._setFavorite(key, { state: 'synced', action: 'add', visibility, error: null });
      this._bookmarksDirty = true; this._clearRetry(key);
    } catch (err) {
      const e = safeErr(err);
      await this._setFavorite(key, { state: 'pending', action: 'add', visibility, error: e });
      if (e.code !== 'auth_required' && this._retryDelays.length > 0) {
        // 首次后台重试前保持 pending；第一次重试用 _performWithLock（失败且可重试则继续下一次）；最终仍失败标 failed
        const timer = setTimeout(async () => {
          this._retryTimers.delete(key);
          const cur = this.favorite.get(key); if (!cur || cur.state === 'synced') return;
          const res = await this._performAdd(key, sourceId, visibility);
          if (res && res.state !== 'synced' && res._retryable) {
            if (this._retryDelays.length <= 1) { await this._setFavorite(key, { state: 'failed', action: 'add', visibility, error: res.error || e }); return; }
            const t2 = setTimeout(async () => {
              this._retryTimers.delete(key);
              const cur2 = this.favorite.get(key); if (!cur2 || cur2.state === 'synced') return;
              const res2 = await this._performAdd(key, sourceId, visibility);
              if (res2 && res2.state !== 'synced') await this._setFavorite(key, { state: 'failed', action: 'add', visibility, error: res2.error || e });
            }, this._retryDelays[1]);
            if (t2.unref) t2.unref(); this._retryTimers.set(key, t2);
          }
        }, this._retryDelays[0]);
        if (timer.unref) timer.unref(); this._retryTimers.set(key, timer);
      } else {
        await this._setFavorite(key, { state: 'failed', action: 'add', visibility, error: e });
      }
    }
  }

  async onLocalRemoved(source, rawSourceId, { keepBookmark = false } = {}) {
    if (source !== 'pixiv') return null;
    await this._ensureFavoriteLoaded();
    const sourceId = stripZeros(rawSourceId); const key = `pixiv:${sourceId}`;
    const settings = await this.auth.getSettings();
    const prev = this.favorite.get(key) || null;
    if (keepBookmark) return { favoriteSync: { state: 'skipped', action: 'delete', visibility: prev?.visibility || settings.bookmarkVisibility || null, updatedAt: new Date().toISOString(), keptBookmark: true }, keptBookmark: true };
    const knownBookmarked = prev && (prev.action !== 'delete') && ['synced', 'pending', 'failed'].includes(prev.state);
    if (!knownBookmarked && !(this._isOAuthReady() && settings.syncBookmarks)) return { favoriteSync: { state: 'skipped', action: 'delete', visibility: null, updatedAt: new Date().toISOString() }, keptBookmark: false };
    if (!this._isOAuthReady()) { const e = { code: 'auth_required', message: '取消 Pixiv 收藏需要 OAuth 登录' }; await this._setFavorite(key, { state: 'failed', action: 'delete', error: e }); return { favoriteSync: this._publicFavorite(this.favorite.get(key)), keptBookmark: false }; }
    const res = await this._performDelete(key, sourceId);
    if (res && res.state === 'pending' && res._retryable) {
      if (this._retryDelays.length > 0) {
        let attempt = 0;
        const run = async () => { this._retryTimers.delete(key); const cur = this.favorite.get(key); if (!cur || cur.state === 'removed') return; attempt += 1; const r = await this._performDelete(key, sourceId); if (r && r.state !== 'removed') { if (attempt < this._retryDelays.length) { const t = setTimeout(run, this._retryDelays[Math.min(attempt, this._retryDelays.length - 1)]); if (t.unref) t.unref(); this._retryTimers.set(key, t); } else await this._setFavorite(key, { state: 'failed', action: 'delete', error: r.error || safeErr(new Error('Pixiv 收藏取消失败')) }); } };
        const t = setTimeout(run, this._retryDelays[0]); if (t.unref) t.unref(); this._retryTimers.set(key, t);
      } else await this._setFavorite(key, { state: 'failed', action: 'delete', error: res.error || safeErr(new Error('Pixiv 收藏取消失败')) });
    }
    return { favoriteSync: this._publicFavorite(this.favorite.get(key)), keptBookmark: false };
  }

  async retryFavoriteSync(body = {}) {
    await this._ensureFavoriteLoaded();
    const only = body && (body.illustId !== undefined || body.sourceId !== undefined) ? stripZeros(body.illustId ?? body.sourceId) : null;
    if (only !== null && !USER_ID_RE.test(only)) throw badRequest('invalid_illust_id', '非法作品 ID');
    const keys = [...this.favorite.keys()].filter((k) => only === null || k === `pixiv:${only}`).filter((k) => { const f = this.favorite.get(k); return f && (f.state === 'failed' || f.state === 'pending'); });
    const results = [];
    for (const key of keys) {
      const f = this.favorite.get(key); const id = key.slice('pixiv:'.length);
      if (f.action === 'delete') { this._clearRetry(key); const r = await this._performDelete(key, id); results.push({ illustId: id, favoriteSync: this._publicFavorite(r) }); }
      else { const settings = await this.auth.getSettings(); const vis = f.visibility || settings.bookmarkVisibility; this._clearRetry(key); const r = await this._performAdd(key, id, vis); results.push({ illustId: id, favoriteSync: this._publicFavorite(r) }); }
    }
    return { ok: results.every((r) => r.favoriteSync && (r.favoriteSync.state === 'synced' || r.favoriteSync.state === 'removed')), retried: results.length, results };
  }

  // ---------------- 虚拟收藏订阅 ----------------
  async ensureVirtualBookmarksSub() {
    const id = this._virtualSubId(); const existing = this.subscriptions._findSub(id); if (existing) return existing;
    return this.subscriptions._locked(async () => {
      const subs = this.subscriptions._subs(); let sub = subs.find((x) => x && x.id === id);
      if (!sub) { const now = new Date().toISOString(); sub = { id, source: 'pixiv', target: 'bookmarks', userId: 'bookmarks', name: 'Pixiv 我的收藏', displayName: 'Pixiv 我的收藏', avatarUrl: null, enabled: true, intervalMin: 60, lastSyncAt: null, lastError: null, worksCount: null, createdAt: now, updatedAt: now, virtualBookmarks: true, hidden: true }; subs.push(sub); await this.runtime.feedStore.set('subscriptions', subs); } return sub;
    });
  }

  async saveBookmark(rawIllustId) {
    const illustId = stripZeros(rawIllustId); if (!USER_ID_RE.test(illustId)) throw badRequest('invalid_illust_id', '非法作品 ID');
    const sub = await this.ensureVirtualBookmarksSub();
    return this.subscriptions.likeBookmark(sub.id, illustId);
  }
}
