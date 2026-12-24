'use strict';

// LiveWallpaper NAS WebUI：原生 JS，无构建链、无外部依赖。
// 所有数据操作都走 /api/*，成功后只刷新对应区域，不整页刷新。

// ---------------------------------------------------------------- 状态

// R33b：当前 Profile 只保存在本浏览器（无服务器全局 active）
const PROFILE_STORAGE_KEY = 'lw.profile';

const state = {
  token: localStorage.getItem('nas-token') || '',
  /** 当前 Profile id（localStorage，缺省/非法回退 default） */
  profile: localStorage.getItem(PROFILE_STORAGE_KEY) || 'default',
  /** 服务端 profile 列表（GET /api/profiles） */
  profiles: [],
  profileBusy: false,
  config: null,
  health: null,
  query: { q: '', type: '', root: '', page: 1, size: 60 },
  wallpapers: { total: 0, page: 1, size: 60, items: [] },
  playlists: [],
  selected: new Set(),
  activePlaylistId: null,
  /** 从播放列表点“从壁纸添加”时记住目标，选完直接加入 */
  addTargetId: null,
  view: 'wallpapers',
  askTokenBusy: false,
  /** R56：保存成功后的壁纸库刷新管理器（合并并发保存、自动重试、dirty 补刷；不静默吞失败） */
  libraryRefresh: { dirty: false, running: false, pending: false, failures: 0, lastError: null, promise: null, lastSuccessAt: 0 },
  wallpaperLoadToken: 0,
  healthLoadToken: 0,
  /** R56：全局保存提示条（聚合连续保存）与定位高亮 */
  savedToast: { items: [], timer: 0, locating: false, locateToken: 0 },
  highlightWorkId: null,
  highlightTimer: 0,
  /** R59：下载队列（后端真实队列；面板/pending 卡/取消/重排） */
  queue: { items: [], recent: [], activeJobId: null, runningCount: 0, queuedCount: 0, pendingCount: 0, maxQueue: 200, open: false, timer: 0, inFlight: false, lastHadPending: false },
  /** R59：壁纸库 revision 外部变更自动同步（轻量 health 轮询） */
  librarySync: { lastRevision: null, lastCount: null, timer: 0, externalTimer: 0, suppressNoticeUntil: 0, checking: false, deleting: false, knownIds: null, knownOrderedIds: [], knownRevision: null },
  updatedToast: { count: 0, timer: 0, locating: false, addedIds: [] },
  unlikeClear: { busy: false, target: null },
};

const TYPE_LABEL = { Img: '图片', Video: '视频', AnimatedImg: '动图', Work: '作品' };

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- 小工具

/** 创建元素：el('div', {class:'x', text:'y'}, [子元素]) */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'className') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      // onclick / onchange 等直接挂监听，避免被 setAttribute 变成字符串
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatSize(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function extOf(name) {
  const dot = String(name).lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toUpperCase();
}

/** Work 的页数：优先用 pageCount，兜底 pages.length（pageCount 缺失/非法时不崩） */
function workPageCount(wallpaper) {
  const pages = Array.isArray(wallpaper.pages) ? wallpaper.pages : [];
  const counted = Number(wallpaper.pageCount);
  if (wallpaper.pageCount !== null && wallpaper.pageCount !== undefined && Number.isFinite(counted) && counted >= 0) {
    return counted;
  }
  return pages.length;
}

/** Work 的展示标题：title 为空时用 name，再空则用 sourceId 兜底 */
function workTitle(wallpaper) {
  const fallback = `作品 ${wallpaper.sourceId || ''}`.trim();
  return wallpaper.title || wallpaper.name || fallback;
}

let toastTimer = 0;
function toast(message, kind = '') {
  const box = $('toast');
  box.textContent = message;
  box.className = `toast ${kind}`.trim();
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 3600);
}

let hintTimer = 0;
function showHint(message, autoHideMs = 7000) {
  const box = $('scan-hint');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(hintTimer);
  if (autoHideMs > 0) {
    hintTimer = setTimeout(() => {
      box.hidden = true;
    }, autoHideMs);
  }
}

function hideHint() {
  clearTimeout(hintTimer);
  $('scan-hint').hidden = true;
}

/** 统一报错：页面 toast + 控制台留一份 */
function reportError(err) {
  console.error(err);
  toast(err && err.message ? err.message : String(err), 'error');
}

// ---------------------------------------------------------------- API 客户端

/** 追加 query 参数（自动处理 ?/&；已存在的同名参数不重复添加） */
function appendQueryParams(url, params) {
  const text = String(url);
  const hashIndex = text.indexOf('#');
  const base = hashIndex >= 0 ? text.slice(0, hashIndex) : text;
  const hash = hashIndex >= 0 ? text.slice(hashIndex) : '';
  const extra = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (new RegExp(`[?&]${key}=`).test(base)) continue;
    extra.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  if (extra.length === 0) return text;
  return `${base}${base.includes('?') ? '&' : '?'}${extra.join('&')}${hash}`;
}

/** 文件 URL：逐段编码 relPath；媒体无法带 header → 追加 profile + token query */
function fileUrl(wallpaper) {
  const segments = String(wallpaper.relPath || '').split('/').map(encodeURIComponent);
  const url = `/files/${encodeURIComponent(wallpaper.rootId)}/${segments.join('/')}`;
  return appendQueryParams(url, { profile: state.profile, token: state.token });
}

/** 视频/作品封面 URL（服务端 /covers/:id 或 /files 原图）；没有封面返回空串；追加 profile + token */
function coverUrl(wallpaper) {
  const url = wallpaper.cover && wallpaper.cover.url ? String(wallpaper.cover.url) : '';
  if (!url) return '';
  return appendQueryParams(url, { profile: state.profile, token: state.token });
}

/** profile 管理接口（/api/profiles*）不使用 profile 上下文 */
function isProfilesApiPath(path) {
  return path === '/api/profiles' || path.startsWith('/api/profiles/') || path.startsWith('/api/profiles?');
}

/** 当前 profile 不存在（被其他端删除等）：提示并回退 default，再重试一次原请求 */
async function fallbackToDefaultProfile() {
  if (state.profile === 'default') return;
  state.profile = 'default';
  localStorage.setItem(PROFILE_STORAGE_KEY, 'default');
  updateProfileSelect();
  toast('当前 Profile 不存在，已切回默认 Profile', 'error');
  try {
    await loadProfiles();
  } catch {
    // 列表刷新失败不影响回退后的请求
  }
  // 重新加载默认 profile 的数据（不 await，避免与当前调用递归）
  setTimeout(() => {
    reloadAllData().catch(reportError);
  }, 0);
}

/** 统一请求：非 /api/profiles* 自动带 X-Profile；401 输入令牌重试；profile_not_found 回退 default 重试一次 */
async function apiFetch(path, { method = 'GET', body, _fallback = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const omitProfile = isProfilesApiPath(path);
  if (!omitProfile) headers['X-Profile'] = state.profile;

  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (res.status === 401 && !state.askTokenBusy) {
    state.askTokenBusy = true;
    let token = null;
    try {
      token = await askText('需要访问令牌', '服务端启用了 AUTH_TOKEN，请输入 Bearer token：', state.token);
    } finally {
      state.askTokenBusy = false;
    }
    if (token) {
      state.token = token;
      localStorage.setItem('nas-token', token);
      return apiFetch(path, { method, body, _fallback });
    }
  }

  if (!res.ok) {
    const err = new Error(payload && payload.error ? payload.error.message : `请求失败：HTTP ${res.status}`);
    err.status = res.status;
    err.code = payload && payload.error ? payload.error.code : '';
    err.details = payload && payload.error ? payload.error : null;
    err.existingId = payload && payload.error ? payload.error.existingId : undefined;
    if (err.code === 'profile_not_found' && !omitProfile && !_fallback && state.profile !== 'default') {
      await fallbackToDefaultProfile();
      return apiFetch(path, { method, body, _fallback: true });
    }
    throw err;
  }
  return payload;
}

/** 文本输入对话框，确定返回输入值，取消/Esc 返回 null */
function askText(title, label, defaultValue = '') {
  return new Promise((resolve) => {
    const dialog = $('dlg-text');
    const form = $('form-text');
    const input = $('text-input');
    $('text-title').textContent = title;
    $('text-label').textContent = label;
    $('text-error').hidden = true;
    input.value = defaultValue;

    // 一次问答结束后摘掉监听，避免下次调用时旧闭包还挂着
    const cleanup = () => {
      form.removeEventListener('submit', onSubmit);
      dialog.removeEventListener('close', onClose);
    };
    function onClose() {
      cleanup();
      resolve(null);
    }
    function onSubmit(event) {
      event.preventDefault();
      const value = input.value.trim();
      const action = event.submitter ? event.submitter.value : 'ok';
      if (action === 'ok' && !value) {
        $('text-error').textContent = '不能为空';
        $('text-error').hidden = false;
        return;
      }
      cleanup();
      dialog.close();
      resolve(action === 'ok' ? value : null);
    }

    form.addEventListener('submit', onSubmit);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    input.focus();
    input.select();
  });
}

// ---------------------------------------------------------------- 加载与状态同步

async function loadConfig() {
  state.config = await apiFetch('/api/config');
  $('server-name').textContent = state.config.server.name || 'LiveWallpaper NAS';
  renderRootFilter();
}

async function loadHealth() {
  const token = ++state.healthLoadToken;
  const profile = state.profile;
  const data = await apiFetch('/api/health');
  // 迟到/旧 profile 的 health 响应不得覆盖更新的计数（避免并发 wallpapers+health 时顶部显示旧数量）
  if (token !== state.healthLoadToken || profile !== state.profile) return false;
  state.health = data;
  const profileName = state.health.profile && state.health.profile.name ? state.health.profile.name : state.profile;
  const parts = [
    `v${state.health.version}`,
    `${state.health.wallpaperCount} 张壁纸`,
    `${state.health.playlistCount} 个播放列表`,
    `${state.health.roots.length} 个壁纸库`,
    `Profile：${profileName}`,
  ];
  $('server-stat').textContent = parts.join(' · ');
  // R59：记录已看到的库版本/真实数量（供自动同步判定）；pending 占位不改变此基线
  if (Number.isFinite(Number(state.health.revision))) {
    const newRevision = Number(state.health.revision);
    state.librarySync.lastRevision = newRevision;
    state.librarySync.lastCount = Number(state.health.wallpaperCount) || 0;
    // R59.3：同步真实 id 快照（自己保存/队列完成后的基线更新也吸收新 id，避免下次外部变更把它误判为新增）；
    // 仅当 export.revision 与当前基线一致才吸收，若期间又有外部变更则留给下次轮询作为 addedIds 处理。
    if (state.librarySync.knownIds === null || state.librarySync.knownRevision !== newRevision) {
      await refreshKnownIdsFromExport({ onlyIfRevision: newRevision });
    }
  }
  return true;
}

/** 重新加载当前 Profile 的配置/健康/壁纸/播放列表 */
async function reloadAllData() {
  await loadConfig();
  await loadHealth();
  await loadWallpapers();
  await loadPlaylists();
  // Pixiv 订阅列表（subscriptions.js；加载失败不阻塞主库）
  if (typeof loadSubscriptions === 'function') {
    try { await loadSubscriptions(); } catch (err) { reportError(err); }
  }
}

// ---------------------------------------------------------------- Profile（R33b）

function currentProfile() {
  return state.profiles.find((profile) => profile.id === state.profile) || null;
}

function profileLabel(profile) {
  if (!profile) return state.profile;
  return profile.isDefault ? `${profile.name}（默认）` : profile.name;
}

function renderProfileSelect() {
  const select = $('profile-select');
  select.textContent = '';
  for (const profile of state.profiles) {
    select.appendChild(el('option', { value: profile.id, text: profileLabel(profile) }));
  }
  if (!state.profiles.some((profile) => profile.id === state.profile)) {
    state.profile = 'default';
    localStorage.setItem(PROFILE_STORAGE_KEY, 'default');
  }
  select.value = state.profile;
  select.disabled = state.profiles.length === 0;
}

function updateProfileSelect() {
  const select = $('profile-select');
  const has = [...select.options].some((option) => option.value === state.profile);
  if (has) select.value = state.profile;
  else renderProfileSelect();
}

async function loadProfiles() {
  const payload = await apiFetch('/api/profiles');
  state.profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  renderProfileSelect();
  return payload;
}

/** 清空与上一个 Profile 相关的 UI 状态（选中/打开详情/预览/分页/根筛选） */
function clearProfileUiState() {
  clearSelection();
  // 取消旧 Profile 的刷新/定位/提示；旧 in-flight 响应靠 token/profile 校验丢弃
  state.wallpaperLoadToken += 1;
  state.healthLoadToken += 1;
  state.libraryRefresh = { dirty: false, running: false, pending: false, failures: 0, lastError: null, promise: null, lastSuccessAt: 0 };
  renderLibraryRefreshStatus();
  state.savedToast.locateToken += 1;
  clearTimeout(state.savedToast.timer);
  state.savedToast = { items: [], timer: 0, locating: false, locateToken: state.savedToast.locateToken };
  hideSavedToastElement();
  clearTimeout(state.highlightTimer);
  state.highlightTimer = 0;
  state.highlightWorkId = null;
  state.activePlaylistId = null;
  state.addTargetId = null;
  state.query.page = 1;
  state.query.root = '';
  state.wallpapers = { total: 0, page: 1, size: state.query.size, items: [] };
  state.playlists = [];
  state.health = null;
  state.config = null;
  // R59：切 Profile 重置队列/自动同步/提示（不串 profile；旧轮询响应靠 profile 校验丢弃）
  clearTimeout(state.queue.timer);
  clearTimeout(state.librarySync.timer);
  clearTimeout(state.librarySync.externalTimer);
  clearTimeout(state.updatedToast.timer);
  state.queue = { items: [], recent: [], activeJobId: null, runningCount: 0, queuedCount: 0, pendingCount: 0, maxQueue: 200, open: false, timer: 0, inFlight: false, lastHadPending: false };
  state.updatedToast = { count: 0, timer: 0, locating: false, addedIds: [] };
  state.librarySync = { lastRevision: null, lastCount: null, timer: 0, externalTimer: 0, suppressNoticeUntil: 0, checking: false, deleting: false, knownIds: null, knownOrderedIds: [], knownRevision: null };
  hideLibraryUpdatedToast();
  closeQueuePanel();
  renderQueueBadge();
  $('grid').textContent = '';
  $('playlist-ul').textContent = '';
  renderPlaylistDetailEmpty();
  renderSelectionBar();
  for (const id of ['dlg-preview', 'dlg-work']) {
    const dialog = $(id);
    if (dialog && dialog.open) dialog.close();
  }
  if (typeof resetSubscriptionsUi === 'function') resetSubscriptionsUi();
}

/** 切换当前 Profile（只影响本浏览器；先清旧数据，再加载新 Profile） */
async function switchProfile(id, { silent = false } = {}) {
  if (state.profileBusy) {
    updateProfileSelect();
    return;
  }
  if (!state.profiles.some((profile) => profile.id === id)) {
    toast('Profile 不存在，请刷新后重试', 'error');
    await loadProfiles().catch(reportError);
    return;
  }
  if (id === state.profile) return;
  state.profileBusy = true;
  try {
    state.profile = id;
    localStorage.setItem(PROFILE_STORAGE_KEY, id);
    updateProfileSelect();
    clearProfileUiState();
    hideHint();
    $('server-stat').textContent = '切换 Profile 中…';
    await reloadAllData();
    if (!silent) toast(`已切换到 Profile「${profileLabel(currentProfile())}」`, 'ok');
  } catch (err) {
    $('server-stat').textContent = '加载 Profile 数据失败';
    reportError(err);
  } finally {
    state.profileBusy = false;
  }
}

function showProfilesError(message) {
  const box = $('profiles-error');
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function renderProfileList() {
  const ul = $('profile-list');
  ul.textContent = '';
  for (const profile of state.profiles) {
    const isCurrent = profile.id === state.profile;
    const actions = [];
    if (!isCurrent) {
      actions.push(
        el('button', {
          type: 'button',
          class: 'btn',
          text: '切换',
          'aria-label': `切换到 Profile ${profile.name}`,
          onclick: () => {
            switchProfile(profile.id).then(() => renderProfileList());
          },
        }),
      );
    }
    actions.push(
      el('button', {
        type: 'button',
        class: 'btn btn-ghost',
        text: '重命名',
        'aria-label': `重命名 Profile ${profile.name}`,
        onclick: () => {
          renameProfileFromDialog(profile).catch(reportError);
        },
      }),
    );
    const del = el('button', {
      type: 'button',
      class: 'btn btn-danger',
      text: '删除',
      'aria-label': `删除 Profile ${profile.name}`,
      onclick: () => {
        deleteProfileFromDialog(profile).catch(reportError);
      },
    });
    if (profile.isDefault) {
      del.disabled = true;
      del.title = '默认 Profile 不可删除';
    }
    actions.push(del);
    ul.appendChild(
      el('li', { class: `profile-row${isCurrent ? ' current' : ''}` }, [
        el('div', { class: 'profile-main' }, [
          el('span', { class: 'profile-name', text: profileLabel(profile) }),
          isCurrent ? el('span', { class: 'profile-badge', text: '当前' }) : null,
          el('span', { class: 'profile-id', text: profile.id }),
        ]),
        el('div', { class: 'profile-actions' }, actions),
      ]),
    );
  }
}

async function openProfilesDialog(message = '') {
  showProfilesError('');
  try {
    await loadProfiles();
  } catch (err) {
    message = message || err.message;
  }
  renderProfileList();
  if (!$('dlg-profiles').open) $('dlg-profiles').showModal();
  if (message) showProfilesError(message);
  $('profile-new-name').focus();
}

async function createProfileFromDialog() {
  const input = $('profile-new-name');
  const name = input.value.trim();
  if (!name) {
    showProfilesError('请输入 Profile 名称');
    input.focus();
    return;
  }
  try {
    const created = await apiFetch('/api/profiles', { method: 'POST', body: { name } });
    input.value = '';
    showProfilesError('');
    toast(`已创建 Profile「${created.name}」，点「切换」即可使用`, 'ok');
    await loadProfiles();
    renderProfileList();
  } catch (err) {
    showProfilesError(err.message);
  }
}

async function renameProfileFromDialog(profile) {
  $('dlg-profiles').close();
  let message = '';
  const name = await askText('重命名 Profile', '新名称：', profile.name);
  if (name !== null) {
    try {
      await apiFetch(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'PATCH', body: { name } });
      toast('Profile 已重命名', 'ok');
      await loadProfiles();
    } catch (err) {
      message = err.message;
    }
  }
  await openProfilesDialog(message);
}

async function deleteProfileFromDialog(profile) {
  if (profile.isDefault) return;
  const ok = window.confirm(
    `确定删除 Profile「${profile.name}」？会删除它的播放列表、封面缓存与占位数据，不会删除壁纸库中的源文件。`,
  );
  if (!ok) return;
  try {
    if (profile.id === state.profile) {
      // 删除当前 Profile 前先切回 default（清旧数据并加载默认数据）
      await switchProfile('default', { silent: true });
    }
    await apiFetch(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
    toast('Profile 已删除', 'ok');
    await loadProfiles();
    renderProfileList();
  } catch (err) {
    showProfilesError(err.message);
  }
}

function renderRootFilter() {
  const select = $('root-filter');
  const previous = state.query.root;
  select.textContent = '';
  select.appendChild(el('option', { value: '', text: '全部壁纸库' }));
  for (const root of (state.config && state.config.roots) || []) {
    select.appendChild(el('option', { value: root.id, text: `${root.label}（${root.id}）` }));
  }
  select.value = previous;
  if (select.value !== previous) {
    select.value = '';
    state.query.root = '';
  }
}

async function loadWallpapers() {
  const token = ++state.wallpaperLoadToken;
  const profile = state.profile;
  const params = new URLSearchParams();
  if (state.query.q) params.set('q', state.query.q);
  if (state.query.type) params.set('type', state.query.type);
  if (state.query.root) params.set('root', state.query.root);
  params.set('page', String(state.query.page));
  params.set('size', String(state.query.size));

  const data = await apiFetch(`/api/wallpapers?${params.toString()}`);
  // 并发筛选/刷新/切 Profile：只接受最后一次请求（及当前 Profile）的响应；失败时调用方保留上一次成功数据
  if (token !== state.wallpaperLoadToken || profile !== state.profile) return false;
  state.wallpapers = data;
  state.query.page = data.page;
  // R59：已删除/不存在的 id 从选择中移除；pending 占位不可选
  const validIds = new Set((data.items || []).filter((w) => !w.pending).map((w) => w.id));
  for (const id of [...state.selected]) if (!validIds.has(id)) state.selected.delete(id);
  renderGrid();
  return true;
}

// ---------------------------------------------------------------- R56：保存后壁纸库刷新 / 保存提示条

const LIBRARY_REFRESH_RETRY_DELAYS_MS = [350, 900];
const SAVED_TOAST_AUTO_HIDE_MS = 12000;

function renderLibraryRefreshStatus() {
  const lr = state.libraryRefresh;
  const box = $('library-refresh-status');
  const text = $('library-refresh-text');
  const btn = $('btn-library-refresh-retry');
  if (!box) return;
  if (!lr.dirty || !lr.lastError) {
    box.hidden = true;
    if (text) text.textContent = '';
    if (btn) btn.disabled = false;
    return;
  }
  box.hidden = false;
  if (text) text.textContent = lr.running ? `壁纸库刷新失败，正在自动重试…（已失败 ${lr.failures} 次）` : '壁纸库刷新失败，点击重试';
  if (btn) btn.disabled = lr.running;
}

/** 串行合并刷新壁纸库 + health；失败保留旧数据并自动重试 2 次（350ms、900ms），仍失败则 dirty + 重试条 */
function runLibraryRefreshCycle() {
  const lr = state.libraryRefresh;
  if (lr.running) {
    lr.pending = true;
    return lr.promise;
  }
  const profile = state.profile;
  lr.running = true;
  lr.pending = false;
  lr.failures = 0;
  lr.lastError = null;
  renderLibraryRefreshStatus();
  lr.promise = (async () => {
    while (true) {
      let err = null;
      try {
        await loadWallpapers();
        await loadHealth();
      } catch (e) {
        err = e;
      }
      if (profile !== state.profile) {
        lr.running = false;
        return false;
      }
      if (!err) {
        lr.dirty = false;
        lr.failures = 0;
        lr.lastError = null;
        lr.lastSuccessAt = Date.now();
        renderLibraryRefreshStatus();
        if (lr.pending) {
          lr.pending = false;
          continue;
        }
        lr.running = false;
        return true;
      }
      lr.dirty = true;
      lr.failures += 1;
      lr.lastError = { message: String(err?.message || '刷新失败').slice(0, 200), code: err?.code || '' };
      renderLibraryRefreshStatus();
      if (lr.failures <= LIBRARY_REFRESH_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, LIBRARY_REFRESH_RETRY_DELAYS_MS[lr.failures - 1]));
        if (profile !== state.profile) {
          lr.running = false;
          return false;
        }
        continue;
      }
      // 自动重试用尽；若期间又有新保存请求，合并为新一轮重试；否则保持 dirty 等用户重试/切回主页/窗口回前台
      if (lr.pending) {
        lr.pending = false;
        lr.failures = 0;
        continue;
      }
      lr.running = false;
      renderLibraryRefreshStatus();
      return false;
    }
  })();
  return lr.promise;
}

/** 保存成功/手动请求刷新：in-flight 时只记 pending（合并多次保存，当前轮成功后补跑最后一轮） */
function requestLibraryRefresh() {
  const lr = state.libraryRefresh;
  lr.dirty = true;
  if (lr.running) {
    lr.pending = true;
    return lr.promise;
  }
  return runLibraryRefreshCycle();
}

/** 手动重试（重试条按钮）/ dirty 补刷（切回壁纸页、窗口回前台） */
function retryLibraryRefresh() {
  const lr = state.libraryRefresh;
  if (lr.running) {
    lr.pending = true;
    return lr.promise;
  }
  lr.failures = 0;
  lr.dirty = true;
  lr.lastError = null;
  renderLibraryRefreshStatus();
  return runLibraryRefreshCycle();
}

function ensureLibraryFresh() {
  const lr = state.libraryRefresh;
  if (!lr.dirty && !lr.running) return Promise.resolve(true);
  if (lr.running) return lr.promise;
  return retryLibraryRefresh();
}

function showSavedToastElement() {
  const node = $('saved-toast');
  if (!node) return;
  node.hidden = false;
  if (typeof node.showPopover === 'function') {
    try {
      if (!node.matches(':popover-open')) node.showPopover();
    } catch { /* fallback: 普通 fixed 提示条 */ }
  }
}

function hideSavedToastElement() {
  const node = $('saved-toast');
  if (!node) return;
  if (typeof node.hidePopover === 'function') {
    try { if (node.matches(':popover-open')) node.hidePopover(); } catch { /* ignore */ }
  }
  node.hidden = true;
}

function renderSavedToast() {
  const st = state.savedToast;
  const text = $('saved-toast-text');
  const viewBtn = $('btn-saved-toast-view');
  if (!text) return;
  if (st.items.length === 0) {
    hideSavedToastElement();
    return;
  }
  const target = st.items[0];
  if (st.items.length === 1) {
    text.textContent = `${target.repaired ? '已补全图包' : '已落盘到壁纸库'}：${target.title || target.workId} · `;
    text.title = target.title || target.workId;
  } else if (st.items.every((item) => item.repaired === true)) {
    text.textContent = `已补全图包 ${st.items.length} 个作品 · `;
    text.title = st.items.map((item) => item.title || item.workId).join('、');
  } else {
    text.textContent = `已落盘 ${st.items.length} 个作品 · `;
    text.title = st.items.map((item) => item.title || item.workId).join('、');
  }
  if (viewBtn) {
    viewBtn.disabled = st.locating;
    viewBtn.textContent = st.locating ? '定位中…' : '查看';
  }
  showSavedToastElement();
  // R59.2：saved-toast 显示时也按当前选择条高度重新 apply，防止先出现 toast 后选择条换行时使用旧值
  scheduleSelectionBarMetrics();
}

function hideSavedToast() {
  const st = state.savedToast;
  clearTimeout(st.timer);
  st.timer = 0;
  st.items = [];
  st.locating = false;
  renderSavedToast();
}

/** 由订阅 like 落盘完成（立即 saved 或 job done）调用；聚合连续保存为「已落盘 N 个作品」 */
function notifyLibrarySaved(info) {
  if (!info || !info.workId) return;
  if (info.profileId && info.profileId !== state.profile) return;
  const st = state.savedToast;
  const workId = String(info.workId);
  const existing = st.items.findIndex((item) => item.workId === workId);
  if (existing >= 0) st.items.splice(existing, 1);
  st.items.unshift({ workId, title: String(info.title || info.workId), repaired: info.repaired === true, at: Date.now() });
  if (st.items.length > 50) st.items.length = 50;
  if (st.locating) st.locateToken += 1;
  st.locating = false;
  renderSavedToast();
  clearTimeout(st.timer);
  st.timer = setTimeout(() => { st.timer = 0; if (!st.locating) hideSavedToast(); }, SAVED_TOAST_AUTO_HIDE_MS);
}

function highlightSavedWork(workId) {
  clearTimeout(state.highlightTimer);
  state.highlightWorkId = workId;
  const cards = [...$('grid').querySelectorAll('.card')];
  for (const c of cards) c.classList.toggle('highlight', c.dataset.id === workId);
  const card = cards.find((c) => c.dataset.id === workId);
  if (card) {
    try { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { try { card.scrollIntoView(); } catch { /* ignore */ } }
    try { card.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  state.highlightTimer = setTimeout(() => {
    if (state.highlightWorkId !== workId) return;
    state.highlightWorkId = null;
    for (const c of $('grid').querySelectorAll('.card.highlight')) c.classList.remove('highlight');
  }, 8000);
}

async function findSavedWorkIndex(workId, { q = '', type = '', root = '' } = {}) {
  const size = 200;
  let page = 1;
  for (let guard = 0; guard < 500; guard += 1) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (type) params.set('type', type);
    if (root) params.set('root', root);
    params.set('page', String(page));
    params.set('size', String(size));
    const data = await apiFetch(`/api/wallpapers?${params.toString()}`);
    const items = Array.isArray(data.items) ? data.items : [];
    const idx = items.findIndex((item) => item.id === workId);
    if (idx >= 0) return (page - 1) * size + idx;
    if (items.length === 0 || page * size >= Number(data.total || 0)) return -1;
    page += 1;
  }
  return -1;
}

async function revealSavedWork(target, { profile, token } = {}) {
  const workId = target && target.workId;
  if (!workId) return false;
  const alive = () => profile === state.profile && token === state.savedToast.locateToken;
  showView('wallpapers'); // 不自动关闭灯箱/不自动播放
  await ensureLibraryFresh();
  if (!alive()) return false;
  const refreshAndFind = async (query) => {
    const idx = await findSavedWorkIndex(workId, query);
    if (idx < 0) return -1;
    const size = Number(state.query.size) || 60;
    const desiredPage = Math.floor(idx / size) + 1;
    if (desiredPage !== state.query.page || !state.wallpapers.items.some((item) => item.id === workId)) {
      state.query.page = desiredPage;
      await loadWallpapers();
    }
    return state.wallpapers.items.some((item) => item.id === workId) ? idx : -1;
  };
  let idx = -1;
  if (state.wallpapers.items.some((item) => item.id === workId)) {
    idx = 0;
  } else {
    // 1) 优先保留当前搜索/类型/root 筛选，在过滤后的分页中定位（必要时翻到目标页）
    try { idx = await refreshAndFind({ q: state.query.q, type: state.query.type, root: state.query.root }); } catch { idx = -1; }
    if (!alive()) return false;
    if (idx < 0) {
      // 2) 当前筛选不包含该 Work（或搜索词/类型/root 过滤掉）→ 清空搜索/类型/root 后在全库定位
      if (state.query.q || state.query.type || state.query.root) {
        state.query.q = '';
        state.query.type = '';
        state.query.root = '';
        state.query.page = 1;
        if ($('search')) $('search').value = '';
        if ($('type-filter')) $('type-filter').value = '';
        if ($('root-filter')) $('root-filter').value = '';
        renderRootFilter();
      }
      try { idx = await refreshAndFind({}); } catch { idx = -1; }
      if (!alive()) return false;
      if (idx < 0) {
        // 3) 索引仍未含该 Work（例如保存后 rescan 曾失败/索引滞后）：强制扫描一次再定位
        try {
          await apiFetch('/api/scan', { method: 'POST' });
          await requestLibraryRefresh();
        } catch { /* fall through to failure feedback */ }
        if (!alive()) return false;
        try { idx = await refreshAndFind({}); } catch { idx = -1; }
        if (!alive()) return false;
      }
    }
  }
  if (idx < 0 || !state.wallpapers.items.some((item) => item.id === workId)) return false;
  highlightSavedWork(workId);
  return true;
}

async function viewSavedToastTarget() {
  const st = state.savedToast;
  if (st.locating || st.items.length === 0) return;
  const target = st.items[0];
  const profile = state.profile;
  const token = ++st.locateToken;
  st.locating = true;
  renderSavedToast();
  try {
    const ok = await revealSavedWork(target, { profile, token });
    if (profile !== state.profile || token !== st.locateToken) return;
    if (ok) {
      hideSavedToast();
    } else {
      st.locating = false;
      renderSavedToast();
      toast('未找到刚保存的作品，壁纸库可能仍在刷新，请稍后重试', 'error');
    }
  } catch (err) {
    if (profile !== state.profile || token !== st.locateToken) return;
    st.locating = false;
    renderSavedToast();
    toast(`查看已保存作品失败：${err?.message || '请稍后重试'}`, 'error');
  }
}

/** 播放列表元数据刷新；reloadDetail=false 时不动当前详情 */
async function loadPlaylists({ reloadDetail = true } = {}) {
  state.playlists = await apiFetch('/api/playlists');
  $('playlist-count').textContent = String(state.playlists.length);
  renderPlaylistList();
  renderAddTargets();

  if (state.activePlaylistId) {
    const stillExists = state.playlists.some((item) => item.id === state.activePlaylistId);
    if (!stillExists) {
      state.activePlaylistId = null;
      state.addTargetId = null;
      renderPlaylistDetailEmpty();
    } else if (reloadDetail) {
      await loadPlaylistDetail(state.activePlaylistId);
    }
  } else {
    renderPlaylistDetailEmpty();
  }
}

async function loadPlaylistDetail(id) {
  const [playlist, expanded] = await Promise.all([
    apiFetch(`/api/playlists/${encodeURIComponent(id)}`),
    apiFetch(`/api/playlists/${encodeURIComponent(id)}?expand=items`),
  ]);
  renderPlaylistDetail(playlist, expanded);
}

// ---------------------------------------------------------------- R59：下载队列 / pending 占位 / 自动同步 / 删除

const QUEUE_ERROR_TEXT = {
  archive_too_large: '图包超过大小/解压限制', archive_invalid: '图包已损坏或内容不安全', archive_unsupported: '图包加密或压缩格式不支持', archive_download_failed: '图包下载失败', upstream_timeout: '上游请求超时', upstream_forbidden: '上游拒绝访问', rate_limited: '上游限流', too_many_pages: '页数超过上限', save_queue_full: '保存队列已满', disk_full: '磁盘空间不足', job_canceled: '已取消', canceled: '已取消',
};
function queueErrorText(err) {
  if (!err) return '未知错误';
  const code = err.code || err.errorCode || '';
  return QUEUE_ERROR_TEXT[code] || err.message || code || '未知错误';
}
function archiveMB(n) { return `${((Number(n) || 0) / (1024 * 1024)).toFixed(2)} MB`; }
function jobProgressText(job) {
  const p = (job && job.progress) || {};
  const done = Number(p.done) || 0; const total = Number(p.total) || 0;
  if (p.phase === 'archive_download') {
    const db = Number(p.doneBytes) || 0; const tb = Number(p.totalBytes) || 0;
    return tb > 0 ? `下载图包中 ${archiveMB(db)} / ${archiveMB(tb)}` : `下载图包中 ${archiveMB(db)}`;
  }
  if (p.phase === 'archive_extract') return total > 0 ? `解压图包中…（共 ${total} 页）` : '解压图包中…';
  if (p.phase === 'finalizing') {
    if ((job && job.hasArchives) || p.archiveCount > 0 || p.archiveImageCount > 0 || p.archiveIndex > 0 || job?.repair) return total > 0 ? `写入图片 ${done}/${total}` : '整理图片中…';
  }
  return total > 0 ? `下载中 ${done}/${total}` : '保存中…';
}
function queueStatusText(job) {
  if (!job) return '';
  if (job.status === 'queued') return `排队中 · 第 ${Math.max(1, Number(job.queuePosition) || 1)} 位`;
  if (job.status === 'running') return job.canceling ? '正在取消…' : jobProgressText(job);
  if (job.status === 'failed') return `失败：${queueErrorText(job.error)}`;
  if (job.status === 'canceled') return '已取消';
  if (job.status === 'done') return '已完成';
  return job.status || '';
}
function pendingProgressText(w) {
  if (w.pendingState === 'queued') return `排队中 · 第 ${Math.max(1, Number(w.queuePosition) || 1)} 位`;
  return jobProgressText({ progress: w.progress || {}, hasArchives: w.hasArchives, status: 'running' });
}
function pendingPercent(w) {
  const p = w.progress || {};
  if (w.pendingState === 'queued') return 0;
  if (p.phase === 'archive_download' && Number(p.totalBytes) > 0) return Math.max(0, Math.min(100, Math.round((Number(p.doneBytes) || 0) / Number(p.totalBytes) * 100)));
  const total = Number(p.total) || 0; const done = Number(p.done) || 0;
  return total > 0 ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : 0;
}

function renderPendingCard(w) {
  const title = w.title || `作品 ${w.sourceId}`;
  const status = pendingProgressText(w);
  const pct = pendingPercent(w);
  const card = el('figure', { class: 'card pending-card', role: 'status', 'aria-live': 'polite', 'aria-label': `${title}，${status}，正在保存中`, dataset: { id: w.id, pendingJob: w.jobId || '' } });
  const thumb = el('div', { className: 'thumb pending-thumb' });
  // R59.1：纯内联 SVG 下载箭头 + CSS 旋转进度环（不依赖 emoji/特殊 Unicode 字体，避免 ▯ 豆腐块）
  const pendingIcon = el('div', { className: 'pending-icon', 'aria-hidden': 'true' });
  pendingIcon.innerHTML = '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true"><circle class="pending-ring" cx="24" cy="24" r="19"/><path class="pending-arrow" d="M24 12v20m0 0l-7.5-7.5M24 32l7.5-7.5M15 39h18"/></svg>';
  thumb.appendChild(pendingIcon);
  thumb.appendChild(el('span', { className: 'badge badge-work', text: w.pendingState === 'queued' ? '排队中' : '下载中' }));
  if (w.hasArchives) thumb.appendChild(el('span', { className: 'pending-archive-badge', text: '含图包' }));
  thumb.appendChild(el('div', { className: 'pending-progress' }, [
    el('div', { className: 'pending-progress-track', 'aria-hidden': 'true' }, [el('div', { className: 'pending-progress-fill', style: `width:${pct}%` })]),
    el('span', { className: 'pending-progress-text', text: status }),
  ]));
  const subText = [w.author || '', w.pendingState === 'queued' ? '等待下载' : '正在保存', w.source || ''].filter(Boolean).join(' · ');
  const meta = el('figcaption', { className: 'card-meta' }, [
    el('span', { className: 'card-name', title, text: title }),
    el('span', { className: 'card-sub', title: subText, text: subText }),
  ]);
  card.append(thumb, meta);
  return card;
}

function renderQueueBadge() {
  const badge = $('queue-count');
  if (badge) badge.textContent = String(Number(state.queue.pendingCount) || 0);
  const btn = $('btn-queue');
  if (btn) btn.classList.toggle('has-active', (Number(state.queue.pendingCount) || 0) > 0);
}
function queueActionButton(label, action, job, disabled = false) {
  const b = el('button', { type: 'button', className: 'btn queue-item-btn', text: label, disabled: disabled ? 'disabled' : undefined, 'aria-label': `${label}：${job.title || job.sourceId}` });
  b.disabled = !!disabled;
  b.addEventListener('click', () => { queueAction(job.id, action).catch(reportError); });
  return b;
}
function renderQueuePanel() {
  const panel = $('queue-panel'); const list = $('queue-list'); const recentBox = $('queue-recent'); const recentWrap = $('queue-recent-wrap');
  if (!panel || !list) return;
  const q = state.queue;
  $('queue-summary').textContent = `正在下载 ${q.runningCount} · 排队 ${q.queuedCount}`;
  list.textContent = '';
  if (!q.items || q.items.length === 0) {
    list.appendChild(el('div', { className: 'queue-empty' }, [
      el('div', { className: 'queue-empty-icon', 'aria-hidden': 'true', text: '✓' }),
      el('div', { text: '当前没有正在下载或排队的任务' }),
      el('div', { className: 'queue-empty-sub', text: '在订阅作品上点「喜欢该作品」后会出现在这里；任务状态也会在壁纸列表中以占位卡显示。' }),
    ]));
  }
  for (const job of q.items || []) {
    const row = el('div', { className: `queue-item ${job.status === 'queued' ? 'queued' : 'running'}${job.canceling ? ' canceling' : ''}`, dataset: { jobId: job.id } });
    const top = el('div', { className: 'queue-item-top' }, [
      el('div', { className: 'queue-item-title', title: job.title || job.sourceId, text: job.title || `作品 ${job.sourceId}` }),
      el('span', { className: `queue-item-status ${job.status}`, text: job.repair ? '补全图包' : (job.status === 'running' ? '保存中' : '排队') }),
    ]);
    row.appendChild(top);
    row.appendChild(el('div', { className: 'queue-item-sub', text: [job.author || '', job.source || '', job.sourceId].filter(Boolean).join(' · ') }));
    row.appendChild(el('div', { className: 'queue-item-progress', text: queueStatusText(job) }));
    if (job.status === 'queued') {
      row.appendChild(el('div', { className: 'queue-item-actions' }, [
        queueActionButton('上移', 'up', job, Number(job.queuePosition) <= 1),
        queueActionButton('置顶', 'top', job, Number(job.queuePosition) <= 1),
        queueActionButton('取消', 'cancel', job, job.cancelable === false),
      ]));
    } else {
      row.appendChild(el('div', { className: 'queue-item-actions' }, [queueActionButton(job.canceling ? '正在取消…' : '取消', 'cancel', job, job.cancelable === false || job.canceling === true)]));
    }
    list.appendChild(row);
  }
  if (recentBox && recentWrap) {
    recentBox.textContent = '';
    const recent = q.recent || [];
    recentWrap.hidden = recent.length === 0;
    for (const job of recent.slice(0, 10)) {
      recentBox.appendChild(el('div', { className: `queue-recent-item ${job.status}` }, [
        el('span', { className: 'queue-recent-title', text: job.title || `作品 ${job.sourceId}` }),
        el('span', { className: 'queue-recent-status', text: job.status === 'canceled' ? '已取消' : `失败：${queueErrorText(job.error)}` }),
      ]));
    }
  }
  const cancelAll = $('btn-queue-cancel-all');
  if (cancelAll) { cancelAll.disabled = q.queuedCount === 0; cancelAll.textContent = q.queuedCount > 0 ? `取消全部排队 (${q.queuedCount})` : '取消全部排队'; }
  const limit = $('queue-limit'); if (limit) limit.textContent = `每 Profile 上限 ${q.maxQueue || 200}`;
}
function openQueuePanel() {
  const panel = $('queue-panel'); const backdrop = $('queue-backdrop'); if (!panel) return;
  state.queue.open = true; panel.hidden = false; if (backdrop) backdrop.hidden = false;
  document.body.classList.add('queue-panel-open');
  $('btn-queue')?.setAttribute('aria-expanded', 'true');
  renderQueuePanel();
  renderLibraryUpdatedToast();
  pollQueue().catch(() => {});
}
function closeQueuePanel() {
  const panel = $('queue-panel'); const backdrop = $('queue-backdrop'); if (!panel) return;
  const wasOpen = state.queue.open;
  state.queue.open = false; panel.hidden = true; if (backdrop) backdrop.hidden = true;
  document.body.classList.remove('queue-panel-open');
  $('btn-queue')?.setAttribute('aria-expanded', 'false');
  if (wasOpen) renderLibraryUpdatedToast();
}
async function queueAction(jobId, action) {
  try {
    if (action === 'cancel') await apiFetch(`/api/works-save-jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} });
    else if (action === 'up' || action === 'top') await apiFetch(`/api/works-save-jobs/${encodeURIComponent(jobId)}/priority`, { method: 'POST', body: { move: action } });
    if (action === 'cancel') toast('已取消该下载任务', 'ok');
    else if (action === 'top') toast('已置顶到队列最前', 'ok');
    else if (action === 'up') toast('已上移一位', 'ok');
  } catch (err) {
    toast(`队列操作失败：${queueErrorText(err)}`, 'error');
    throw err;
  }
  await pollQueue({ forceRefresh: true }).catch(() => {});
  if (action !== 'up' && action !== 'top') { setTimeout(() => pollQueue().catch(() => {}), 250); }
}
function scheduleQueuePoll(delay) {
  clearTimeout(state.queue.timer);
  if (document.visibilityState !== 'visible') return;
  state.queue.timer = setTimeout(() => { pollQueue().catch(() => {}); }, typeof delay === 'number' ? delay : (state.queue.pendingCount > 0 ? 900 : 5000));
}
async function pollQueue({ forceRefresh = false } = {}) {
  if (state.queue.inFlight || state.profileBusy) return;
  if (document.visibilityState !== 'visible' && !forceRefresh) return;
  state.queue.inFlight = true; const profile = state.profile;
  const prevKey = JSON.stringify((state.queue.items || []).map((x) => [x.id, x.status, x.progress, x.queuePosition, x.canceling]));
  const prevHad = (state.queue.items || []).length > 0;
  try {
    const data = await apiFetch('/api/works-save-queue');
    if (profile !== state.profile) return;
    const keepOpen = state.queue.open;
    state.queue = { ...state.queue, ...data, open: keepOpen };
    renderQueueBadge();
    if (state.queue.open) renderQueuePanel();
    const activeNow = (Number(data.pendingCount) || 0) > 0;
    const newKey = JSON.stringify((data.items || []).map((x) => [x.id, x.status, x.progress, x.queuePosition, x.canceling]));
    if (activeNow || prevHad) state.librarySync.suppressNoticeUntil = Date.now() + 5000;
    if (activeNow || forceRefresh || prevKey !== newKey || prevHad !== activeNow) {
      // 队列活动/完成/失败/取消：自动刷新占位卡/真实 Work 与计数（不弹 R56 保存提示；R56/R58 自己保存提示条保持独立）
      await loadWallpapers().catch(() => {});
      if (!activeNow || prevHad !== activeNow) await loadHealth().catch(() => {});
    }
  } catch { /* 队列轮询失败静默，保留旧状态 */ }
  finally { state.queue.inFlight = false; scheduleQueuePoll(); }
}

// R59.3：维护当前 profile 真实壁纸 id 集合（来自 /api/export，与 WPF 当前全量同源）；用于精确追踪外部新增 ids
async function refreshKnownIdsFromExport({ onlyIfRevision = null } = {}) {
  const profile = state.profile;
  try {
    const exp = await apiFetch('/api/export');
    if (profile !== state.profile) return null;
    const expRev = Number(exp.revision);
    // 只在 revision 与基线一致时吸收，避免把「尚未被 health 轮询发现的外部新增」提前并入 knownIds 导致漏提示
    if (onlyIfRevision !== null && (!Number.isFinite(expRev) || expRev !== Number(onlyIfRevision))) return null;
    if (onlyIfRevision !== null && Number(state.librarySync.lastRevision) !== Number(onlyIfRevision)) return null;
    const real = (Array.isArray(exp.wallpapers) ? exp.wallpapers : []).filter((w) => w && !w.pending);
    state.librarySync.knownIds = new Set(real.map((w) => w.id));
    state.librarySync.knownOrderedIds = real.map((w) => w.id);
    state.librarySync.knownRevision = Number.isFinite(expRev) ? expRev : state.librarySync.lastRevision;
    return exp;
  } catch { return null; }
}
/** 全量分页扫描：按当前列表顺序（含 pending 前置）找到真实壁纸位置，再换算为当前 size 的页号；不存在返回 null */
async function findWallpaperPageById(id, size) {
  const scanSize = 200;
  let page = 1;
  for (let guard = 0; guard < 500; guard += 1) {
    const data = await apiFetch(`/api/wallpapers?page=${page}&size=${scanSize}`);
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) return null;
    const idx = items.findIndex((w) => w && !w.pending && w.id === id);
    if (idx >= 0) {
      const absolutePosition = (page - 1) * scanSize + idx;
      return Math.floor(absolutePosition / Math.max(1, Number(size) || 60)) + 1;
    }
    if (page * scanSize >= (Number(data.total) || 0)) return null;
    page += 1;
  }
  return null;
}

// -------- 壁纸库 revision 轻量轮询（其它客户端/外部改动自动同步；自己 R56 保存/队列完成去重）
async function refreshLibraryPreservingView() {
  await loadWallpapers();
  if (state.wallpapers.items.length === 0 && state.wallpapers.total > 0) {
    state.query.page = Math.max(1, Math.ceil(state.wallpapers.total / (state.wallpapers.size || state.query.size || 60)));
    await loadWallpapers();
  }
  await loadHealth();
}
async function pollLibraryRevision() {
  if (state.librarySync.checking || state.libraryRefresh.running || state.profileBusy || state.librarySync.deleting) { scheduleLibrarySync(); return; }
  if (document.visibilityState !== 'visible') return;
  state.librarySync.checking = true; const profile = state.profile;
  try {
    const data = await apiFetch('/api/health');
    if (profile !== state.profile) return;
    const prevRev = state.librarySync.lastRevision; const prevCount = state.librarySync.lastCount;
    const rev = Number(data.revision); const count = Number(data.wallpaperCount) || 0;
    if (prevRev === null || prevCount === null) {
      state.librarySync.lastRevision = Number.isFinite(rev) ? rev : 0; state.librarySync.lastCount = count;
    } else if ((Number.isFinite(rev) && rev !== prevRev) || count !== prevCount) {
      // R59.3：revision 变化时抓当前 profile 全量 export，对比旧 knownIds 得到本次真实新增 ids（按服务端 relPath 顺序）
      const exp = await apiFetch('/api/export');
      if (profile !== state.profile) return;
      const real = (Array.isArray(exp.wallpapers) ? exp.wallpapers : []).filter((w) => w && !w.pending);
      const oldIds = state.librarySync.knownIds;
      const addedIds = oldIds ? real.filter((w) => !oldIds.has(w.id)).map((w) => w.id) : [];
      state.librarySync.knownIds = new Set(real.map((w) => w.id));
      state.librarySync.knownOrderedIds = real.map((w) => w.id);
      state.librarySync.knownRevision = Number.isFinite(Number(exp.revision)) ? Number(exp.revision) : rev;
      const allowNotice = addedIds.length > 0 && Date.now() > state.librarySync.suppressNoticeUntil && !state.queue.open;
      // 保留 q/type/root/page；若当前页越界由 refreshLibraryPreservingView 回退有效页（loadHealth 发现 knownRevision 已同步不会重复抓 export）
      await refreshLibraryPreservingView();
      if (allowNotice && profile === state.profile) showLibraryUpdatedToast(addedIds.length, addedIds);
    }
  } catch { /* 轮询失败静默保留旧列表/旧提示状态；下轮退避 */ }
  finally {
    state.librarySync.checking = false;
    scheduleLibrarySync(document.visibilityState === 'visible' ? 2800 : 10000);
  }
}
function scheduleLibrarySync(delay = 2800) {
  clearTimeout(state.librarySync.timer);
  if (document.visibilityState !== 'visible') return;
  state.librarySync.timer = setTimeout(() => { pollLibraryRevision().catch(() => {}); }, delay);
}

function renderLibraryUpdatedToast() {
  const box = $('library-updated-toast'); if (!box) return;
  const st = state.updatedToast;
  const show = Number(st.count) > 0 && !state.queue.open;
  const text = $('library-updated-text');
  const viewBtn = $('btn-library-updated-view');
  if (!show) {
    box.hidden = true;
    // 隐藏时复位按钮（否则定位完成后按钮残留 disabled，下次提示/测试都会异常）
    if (viewBtn) { viewBtn.disabled = false; viewBtn.textContent = '查看最新'; }
    return;
  }
  if (text) text.textContent = `壁纸库已更新：新增 ${st.count} 个壁纸`;
  if (viewBtn) { viewBtn.disabled = st.locating === true; viewBtn.textContent = st.locating ? '定位中…' : '查看最新'; }
  // R59.1：in-flow 提示行（位于顶栏/library-refresh-status 之后、main 之前）；不 popover、不 fixed，天然不遮顶栏与首卡
  box.hidden = false;
}
function showLibraryUpdatedToast(count, addedIds = []) {
  const st = state.updatedToast;
  const ids = Array.isArray(addedIds) ? addedIds.filter((x) => typeof x === 'string' && x) : [];
  // 新批次到来：替换 addedIds/计数（提示仍只保留一条，不叠加）
  st.count = ids.length > 0 ? ids.length : count;
  st.addedIds = ids;
  st.locating = false;
  clearTimeout(st.timer);
  st.timer = setTimeout(() => { st.timer = 0; hideLibraryUpdatedToast(); }, 8000);
  renderLibraryUpdatedToast();
}
function hideLibraryUpdatedToast() {
  const st = state.updatedToast;
  clearTimeout(st.timer); st.timer = 0; st.count = 0; st.locating = false; st.addedIds = [];
  renderLibraryUpdatedToast();
}
/**
 * R59.3「查看最新」：只从 notice 记录的真实 addedIds 中选目标（按服务端 relPath 顺序的第一个仍在库的新增项；
 * 若已不可用/被删，依次尝试下一个 addedId；全部不存在 → 提示未找到且不误高亮旧项）。
 * 若当前无冲突筛选且目标已在当前页，直接滚动/聚焦/高亮（不重载）；否则清 q/type/root，按全量分页定位目标所在页，
 * loadWallpapers 到该页后在 DOM 找 data-id 对应真实卡再高亮；不自动播放/不弹灯箱。
 */
async function viewLibraryUpdatedLatest() {
  const st = state.updatedToast;
  if (st.locating || st.count <= 0) return;
  st.locating = true;
  renderLibraryUpdatedToast();
  const profile = state.profile;
  const candidates = Array.isArray(st.addedIds) ? st.addedIds.slice() : [];
  try {
    showView('wallpapers');
    const hadFilters = Boolean(state.query.q || state.query.type || state.query.root);
    // 目标已在当前页且无筛选冲突：直接高亮当前 DOM 中该 id（不重载/不切换页）
    if (!hadFilters && candidates.length > 0) {
      const inPage = candidates.find((id) => (state.wallpapers.items || []).some((w) => w && !w.pending && w.id === id));
      if (inPage) {
        const card = document.querySelector(`#grid .card[data-id="${CSS.escape(inPage)}"]`);
        if (card && !card.classList.contains('pending-card')) {
          highlightSavedWork(inPage);
          hideLibraryUpdatedToast();
          return;
        }
      }
    }
    // 清冲突筛选（清空搜索/类型/root 与对应控件），保留当前每页数量
    state.query.q = ''; state.query.type = ''; state.query.root = '';
    if ($('search')) $('search').value = '';
    if ($('type-filter')) $('type-filter').value = '';
    if ($('root-filter')) $('root-filter').value = '';
    const size = Number(state.query.size) || 60;
    if (candidates.length === 0) {
      hideLibraryUpdatedToast();
      toast('本次新增的壁纸已不存在，可能已被删除', 'error');
      return;
    }
    let chosen = null; let chosenPage = null;
    for (const id of candidates) {
      if (profile !== state.profile) return;
      const pg = await findWallpaperPageById(id, size);
      if (pg !== null) { chosen = id; chosenPage = pg; break; }
    }
    if (chosen === null) {
      // 全部新增 id 已不在库中（新增后立即删除）：正常刷新/清筛选，但绝不拿旧项冒充新增高亮
      state.query.page = 1;
      await loadWallpapers().catch(() => {});
      hideLibraryUpdatedToast();
      toast('本次新增的壁纸已不存在，可能已被删除', 'error');
      return;
    }
    state.query.page = chosenPage;
    await loadWallpapers();
    if (profile !== state.profile) return;
    let card = document.querySelector(`#grid .card[data-id="${CSS.escape(chosen)}"]:not(.pending-card)`);
    if (!card) {
      // pending 占用/并发删除导致位置偏移：重新全量扫描一次目标实际页
      const pg2 = await findWallpaperPageById(chosen, size);
      if (pg2 !== null && pg2 !== state.query.page) { state.query.page = pg2; await loadWallpapers(); }
      card = document.querySelector(`#grid .card[data-id="${CSS.escape(chosen)}"]:not(.pending-card)`);
    }
    if (card) {
      highlightSavedWork(chosen);
      hideLibraryUpdatedToast();
    } else {
      hideLibraryUpdatedToast();
      toast('本次新增的壁纸已不存在，可能已被删除', 'error');
    }
  } catch (err) {
    st.locating = false; st.addedIds = [];
    renderLibraryUpdatedToast();
    toast(`查看最新壁纸失败：${err?.message || '请稍后重试'}`, 'error');
  }
}

// -------- R59：批量删除（复用多选；仅真实壁纸，不删除 pending 占位）
function openDeleteSelectedDialog() {
  const ids = [...state.selected].filter((id) => (state.wallpapers.items || []).some((w) => w.id === id && !w.pending));
  if (ids.length === 0) return;
  state.deleteTargetIds = ids;
  const desc = $('delete-wallpapers-desc');
  if (desc) desc.textContent = `将删除选中的 ${ids.length} 个壁纸（作品会删除整个作品目录，普通壁纸删除单文件）。`;
  const err = $('delete-wallpapers-error'); if (err) { err.hidden = true; err.textContent = ''; }
  const confirm = $('btn-delete-confirm'); if (confirm) confirm.disabled = false;
  const dlg = $('dlg-delete-wallpapers'); if (dlg && !dlg.open) dlg.showModal();
}
async function confirmDeleteSelected() {
  if (state.librarySync.deleting) return;
  const ids = Array.isArray(state.deleteTargetIds) ? state.deleteTargetIds.slice() : [];
  if (ids.length === 0) return;
  const confirm = $('btn-delete-confirm'); const errBox = $('delete-wallpapers-error');
  state.librarySync.deleting = true; if (confirm) { confirm.disabled = true; confirm.textContent = '删除中…'; }
  try {
    const res = await apiFetch('/api/wallpapers/batch-delete', { method: 'POST', body: { ids } });
    for (const r of res.results || []) if (r.ok) state.selected.delete(r.id);
    state.deleteTargetIds = [];
    const dlg = $('dlg-delete-wallpapers'); if (dlg && dlg.open) dlg.close();
    await refreshLibraryPreservingView().catch(() => {});
    await loadPlaylists().catch(() => {});
    if (res.failedCount > 0) {
      const failedText = (res.results || []).filter((r) => !r.ok).slice(0, 3).map((r) => `${r.id}：${r.message || r.code || '失败'}`).join('；');
      toast(`已删除 ${res.deletedCount} 个，失败 ${res.failedCount} 个${failedText ? `（${failedText}）` : ''}`, 'error');
    } else toast(`已删除 ${res.deletedCount} 个壁纸${res.freedBytes ? `，释放 ${formatSize(res.freedBytes)}` : ''}`, 'ok');
  } catch (err) {
    if (errBox) { errBox.hidden = false; errBox.textContent = `删除失败：${err?.message || '请稍后重试'}`; }
  } finally {
    state.librarySync.deleting = false;
    if (confirm) { confirm.disabled = false; confirm.textContent = '确认删除'; }
  }
}

// ---------------------------------------------------------------- 壁纸网格

function renderGrid() {
  const grid = $('grid');
  grid.textContent = '';
  const fragment = document.createDocumentFragment();
  for (const wallpaper of state.wallpapers.items) fragment.appendChild(wallpaper.pending ? renderPendingCard(wallpaper) : renderCard(wallpaper));
  grid.appendChild(fragment);

  $('grid-empty').hidden = state.wallpapers.items.length > 0;

  const totalPages = Math.max(1, Math.ceil(state.wallpapers.total / state.wallpapers.size));
  $('page-info').textContent = `第 ${state.wallpapers.page} / ${totalPages} 页 · 共 ${state.wallpapers.total} 张`;
  $('btn-prev').disabled = state.wallpapers.page <= 1;
  $('btn-next').disabled = state.wallpapers.page >= totalPages;

  renderSelectionBar();
}

/**
 * 「底层模糊 + 上层原图」两层缩略图（移植客户端效果）：
 *   .thumb-bg   同图放大 12% + blur(14px) 铺满整格，负责填满留白；
 *   .thumb-mask 半透明黑遮罩，压低模糊层亮度让主体更突出；
 *   .thumb-fg   同图 object-fit: contain 居中完整显示，不裁切。
 * 图片与视频封面共用。
 */
function appendFillThumb(thumb, { src, alt }) {
  if (!src) return;
  const bg = el('img', {
    className: 'thumb-bg',
    src,
    alt: '',
    'aria-hidden': 'true',
    loading: 'lazy',
    decoding: 'async',
  });
  const mask = el('div', { className: 'thumb-mask', 'aria-hidden': 'true' });
  const fg = el('img', { className: 'thumb-fg', src, alt, loading: 'lazy', decoding: 'async' });

  // 前景图加载失败就整体退化成占位，避免只亮着模糊底图
  fg.addEventListener(
    'error',
    () => {
      for (const node of [bg, mask, fg]) node.remove();
      thumb.appendChild(el('div', { className: 'thumb-video', text: '预览加载失败' }));
    },
    { once: true },
  );

  thumb.append(bg, mask, fg);
}

function renderCard(wallpaper) {
  const selected = state.selected.has(wallpaper.id);
  const isWork = wallpaper.type === 'Work';
  const pageCount = isWork ? workPageCount(wallpaper) : 0;
  const displayName = isWork ? workTitle(wallpaper) : wallpaper.name;
  const ariaLabel = isWork
    ? `${displayName}，作品，共 ${pageCount} 页${wallpaper.author ? `，作者 ${wallpaper.author}` : ''}`
    : `${wallpaper.name}，${TYPE_LABEL[wallpaper.type] || wallpaper.type}，${formatSize(wallpaper.size)}`;
  const card = el('figure', {
    class: `card${selected ? ' selected' : ''}${state.highlightWorkId === wallpaper.id ? ' highlight' : ''}`,
    tabindex: '0',
    role: 'button',
    'aria-label': ariaLabel,
    dataset: { id: wallpaper.id },
  });

  const thumb = el('div', { className: 'thumb' });
  const cover = coverUrl(wallpaper);
  if (isWork) {
    // 作品封面用 cover.url（/files 原图）；缺失时给占位，不生成缩略图
    if (cover) appendFillThumb(thumb, { src: cover, alt: displayName });
    else thumb.appendChild(el('div', { className: 'thumb-video', text: '暂无封面' }));
  } else if (wallpaper.type === 'Video' && !cover) {
    // 封面还没生成好（后台队列在跑）时保持播放占位
    thumb.appendChild(el('div', { className: 'thumb-video' }, [el('div', { className: 'play', text: '▶' })]));
  } else {
    appendFillThumb(thumb, { src: cover || fileUrl(wallpaper), alt: wallpaper.name });
  }

  const badgeClass = isWork
    ? 'badge badge-work'
    : wallpaper.type === 'Video'
      ? 'badge badge-video'
      : wallpaper.type === 'AnimatedImg'
        ? 'badge badge-anim'
        : 'badge';
  const badgeText = isWork ? TYPE_LABEL.Work : `${TYPE_LABEL[wallpaper.type] || '未知'} · ${extOf(wallpaper.name)}`;
  thumb.appendChild(el('span', { className: badgeClass, text: badgeText }));
  if (isWork) {
    thumb.appendChild(el('span', { className: 'count-badge', title: `共 ${pageCount} 页`, text: `×${pageCount}` }));
  }

  const checkbox = el('input', {
    type: 'checkbox',
    className: 'check',
    title: isWork ? '选择这个作品' : '选择这张壁纸',
    'aria-label': `选择 ${displayName}`,
  });
  checkbox.checked = selected;
  checkbox.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleSelect(wallpaper.id, checkbox.checked);
  });
  thumb.appendChild(checkbox);

  // 作品信息区：标题 + 作者（没有作者时用来源/页数）；普通壁纸维持大小 + 路径
  const subText = isWork
    ? [wallpaper.author || '', `${pageCount} 页`, wallpaper.source || ''].filter(Boolean).join(' · ') || wallpaper.relPath || ''
    : `${formatSize(wallpaper.size)} · ${wallpaper.relPath || ''}`;
  const meta = el('figcaption', { className: 'card-meta' }, [
    el('span', { className: 'card-name', title: displayName, text: displayName }),
    el('span', {
      className: 'card-sub',
      title: isWork ? [wallpaper.author || '', `${pageCount} 页`].filter(Boolean).join(' · ') : wallpaper.relPath || '',
      text: subText,
    }),
  ]);

  card.append(thumb, meta);
  card.addEventListener('click', () => openItem(wallpaper));
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openItem(wallpaper);
    }
  });
  return card;
}

/** 卡片点击入口：Work 打开画廊，其它类型维持灯箱预览 */
function openItem(wallpaper) {
  if (wallpaper.type === 'Work') openWorkGallery(wallpaper);
  else openPreview(wallpaper);
}

/** 作品画廊：列出 pages 的懒加载缩略图，点某一页打开大图/视频预览 */
function openWorkGallery(wallpaper) {
  const pages = Array.isArray(wallpaper.pages) ? wallpaper.pages : [];
  const title = workTitle(wallpaper);
  const pageCount = pages.length || workPageCount(wallpaper);
  $('work-title').textContent = title;
  $('work-meta').textContent = `作者：${wallpaper.author || '未知'} · 共 ${pageCount} 页${wallpaper.source ? ` · 来源：${wallpaper.source}` : ''}`;

  const box = $('work-pages');
  box.textContent = '';
  if (pages.length === 0) {
    box.appendChild(el('p', { className: 'empty', text: '这个作品没有可显示的页面。' }));
  } else {
    pages.forEach((page, index) => {
      const relPath = page.relPath || '';
      const pageType = page.type || 'Img';
      const src = fileUrl({ rootId: wallpaper.rootId, relPath });
      const label = `第 ${index + 1} 页 · ${page.name || relPath}`;
      const button = el('button', {
        type: 'button',
        className: 'work-page',
        title: label,
        'aria-label': `${title} ${label}`,
      });
      if (pageType === 'Video') {
        button.appendChild(el('video', { src, muted: 'muted', preload: 'metadata', playsinline: 'playsinline', 'aria-hidden': 'true' }));
        button.appendChild(el('span', { className: 'work-page-play', 'aria-hidden': 'true', text: '▶' }));
      } else {
        button.appendChild(el('img', { src, alt: `${title} ${label}`, loading: 'lazy', decoding: 'async' }));
      }
      button.appendChild(el('span', { className: 'work-page-index', text: String(index + 1) }));
      button.addEventListener('click', () => {
        openPreview(
          { rootId: wallpaper.rootId, relPath, name: page.name || relPath, type: pageType },
          `${title} · 第 ${index + 1} / ${pages.length} 页`,
        );
      });
      box.appendChild(button);
    });
  }
  $('dlg-work').showModal();
}

function openPreview(wallpaper, titleText = '') {
  const body = $('preview-body');
  body.textContent = '';
  $('preview-title').textContent = titleText || `${wallpaper.name} · ${formatSize(wallpaper.size)}`;
  if (wallpaper.type === 'Video') {
    const video = el('video', { controls: 'controls', autoplay: 'autoplay', src: fileUrl(wallpaper) });
    body.appendChild(video);
  } else {
    body.appendChild(el('img', { src: fileUrl(wallpaper), alt: wallpaper.name }));
  }
  $('dlg-preview').showModal();
}

// ---------------------------------------------------------------- 多选

function toggleSelect(id, selected) {
  if (selected) state.selected.add(id);
  else state.selected.delete(id);
  const card = $('grid').querySelector(`[data-id="${id}"]`);
  if (card) {
    card.classList.toggle('selected', selected);
    const box = card.querySelector('input.check');
    if (box) box.checked = selected;
  }
  renderSelectionBar();
}

function clearSelection() {
  state.selected.clear();
  for (const card of $('grid').querySelectorAll('.card.selected')) {
    card.classList.remove('selected');
    const box = card.querySelector('input.check');
    if (box) box.checked = false;
  }
  renderSelectionBar();
}

// R59.2：选择条高度随窗口 resize/旋转/换行动态变化；ResizeObserver + resize/orientationchange/visualViewport 重新测量，
// 仅当 --selection-bar-offset 实际变化才写 CSS 变量；rAF 合并同一帧多次触发；退出选择模式清理变量。
let selectionBarRaf = 0;
let selectionBarObserver = null;
let lastSelectionBarOffset = '';
function syncSelectionBarOffset() {
  if (selectionBarRaf) { cancelAnimationFrame(selectionBarRaf); selectionBarRaf = 0; }
  const bar = $('selection-bar');
  const active = document.body.classList.contains('selection-mode') && bar && !bar.hidden;
  if (!active) {
    if (lastSelectionBarOffset !== '') {
      document.documentElement.style.removeProperty('--selection-bar-offset');
      lastSelectionBarOffset = '';
    }
    return;
  }
  const rect = bar.getBoundingClientRect();
  if (!rect || rect.height <= 0) return;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  // clamp 合理范围：保持原规则 height+16(底距)+12(间隙)；极端矮视口中最多到视口高度-64px，避免 toast 被顶出屏幕
  const offset = Math.max(0, Math.min(Math.ceil(rect.height) + 16 + 12, Math.max(0, viewportHeight - 64)));
  const next = `${offset}px`;
  if (next !== lastSelectionBarOffset) {
    document.documentElement.style.setProperty('--selection-bar-offset', next);
    lastSelectionBarOffset = next;
  }
}
function scheduleSelectionBarMetrics() {
  if (selectionBarRaf) return;
  selectionBarRaf = requestAnimationFrame(() => {
    selectionBarRaf = 0;
    syncSelectionBarOffset();
  });
}
function setupSelectionBarMetrics() {
  if (selectionBarObserver) return;
  const bar = $('selection-bar');
  if (!bar) return;
  if (typeof ResizeObserver === 'function') {
    // 观察选择条自身：桌面↔390 换行/内容增减/resize 引起高度变化都会回调；CSS 变量只影响 saved-toast 的 bottom，不会反过来改选择条布局
    selectionBarObserver = new ResizeObserver(() => scheduleSelectionBarMetrics());
    selectionBarObserver.observe(bar);
  }
  window.addEventListener('resize', scheduleSelectionBarMetrics, { passive: true });
  window.addEventListener('orientationchange', scheduleSelectionBarMetrics, { passive: true });
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', scheduleSelectionBarMetrics, { passive: true });
  }
}

function renderSelectionBar() {
  const bar = $('selection-bar');
  const count = state.selected.size;
  $('selected-count').textContent = String(count);
  bar.hidden = count === 0;
  document.body.classList.toggle('selection-mode', count > 0);
  // R59.2：同步在 rAF/ResizeObserver/window resize/orientationchange/visualViewport 中重新测量；退出选择模式时清理变量
  scheduleSelectionBarMetrics();
  const del = $('btn-delete-selected');
  if (del) { del.textContent = `删除所选 (${count})`; del.disabled = count === 0; }
  if (count > 0) renderAddTargets();
}

function renderAddTargets() {
  const select = $('add-target');
  const preferred = state.addTargetId || state.activePlaylistId || select.value;
  select.textContent = '';
  if (state.playlists.length === 0) {
    select.appendChild(el('option', { value: '', text: '（还没有播放列表）' }));
    return;
  }
  for (const playlist of state.playlists) {
    select.appendChild(el('option', { value: playlist.id, text: `${playlist.name}（${playlist.items.length}）` }));
  }
  const values = state.playlists.map((item) => item.id);
  select.value = values.includes(preferred) ? preferred : values[0];
}

/** 把当前选中的壁纸加入指定播放列表 */
async function addSelectedToPlaylist(playlistId) {
  const ids = [...state.selected];
  if (ids.length === 0) return;
  if (!playlistId) {
    toast('先选一个目标播放列表', 'error');
    return;
  }
  const playlist = await apiFetch(`/api/playlists/${encodeURIComponent(playlistId)}`);
  const merged = [...playlist.items, ...ids];
  await apiFetch(`/api/playlists/${encodeURIComponent(playlistId)}/items`, {
    method: 'PUT',
    body: { items: merged },
  });
  clearSelection();
  state.activePlaylistId = playlistId;
  state.addTargetId = null;
  await loadPlaylists();
  toast(`已加入「${playlist.name}」`, 'ok');
}

async function createPlaylistWithItems(name, items) {
  const playlist = await apiFetch('/api/playlists', { method: 'POST', body: { name, items } });
  clearSelection();
  state.activePlaylistId = playlist.id;
  state.addTargetId = null;
  await loadPlaylists();
  return playlist;
}

// ---------------------------------------------------------------- 播放列表视图

function renderPlaylistList() {
  const ul = $('playlist-ul');
  ul.textContent = '';
  for (const playlist of state.playlists) {
    const active = playlist.id === state.activePlaylistId;
    const button = el('button', {
      type: 'button',
      class: `pl-item${active ? ' active' : ''}`,
      'aria-current': active ? 'true' : 'false',
    }, [
      el('span', { className: 'pl-name', text: playlist.name }),
      el('span', { className: 'pl-count', text: `${playlist.items.length} 张` }),
    ]);
    button.addEventListener('click', () => {
      state.activePlaylistId = playlist.id;
      state.addTargetId = null;
      renderPlaylistList();
      loadPlaylistDetail(playlist.id).catch(reportError);
    });
    ul.appendChild(el('li', {}, [button]));
  }
  $('pl-empty').hidden = state.playlists.length > 0;
}

function renderPlaylistDetailEmpty() {
  $('playlist-detail').textContent = '';
  $('playlist-detail').appendChild(el('p', { className: 'empty', text: '选择左侧的播放列表，或新建一个。' }));
}

function renderPlaylistDetail(playlist, expanded) {
  const box = $('playlist-detail');
  box.textContent = '';

  const wallpaperById = new Map(expanded.items.map((item) => [item.id, item]));

  const head = el('div', { className: 'pl-detail-head' }, [
    el('div', {}, [
      el('h2', { text: playlist.name }),
      el('div', {
        className: 'meta',
        text: `创建于 ${formatTime(playlist.createdAt)} · 更新于 ${formatTime(playlist.updatedAt)} · ${playlist.items.length} 个成员`,
      }),
    ]),
    el('div', { className: 'pl-actions' }, [
      el('button', { type: 'button', class: 'btn', text: '重命名', onclick: () => renamePlaylist(playlist) }),
      el('button', {
        type: 'button',
        class: 'btn',
        text: '从壁纸添加',
        onclick: () => startAddMembers(playlist),
      }),
      el('button', { type: 'button', class: 'btn btn-danger', text: '删除', onclick: () => deletePlaylist(playlist) }),
    ]),
  ]);

  const durationInput = el('input', { type: 'text', value: playlist.settings.duration, maxlength: '8', 'aria-label': '播放时长' });
  durationInput.addEventListener('change', () => {
    const value = durationInput.value.trim();
    if (!/^(?:\d{1,2}:)?\d{1,2}:\d{2}$/.test(value)) {
      toast('时长格式应为 mm:ss 或 hh:mm:ss', 'error');
      durationInput.value = playlist.settings.duration;
      return;
    }
    patchSettings(playlist, { duration: value }).catch(reportError);
  });

  const shuffleInput = el('input', { type: 'checkbox' });
  shuffleInput.checked = !!playlist.settings.shuffle;
  shuffleInput.addEventListener('change', () => {
    patchSettings(playlist, { shuffle: shuffleInput.checked }).catch(reportError);
  });

  const settingsRow = el('div', { className: 'pl-settings' }, [
    el('label', {}, ['时长 ', durationInput]),
    el('label', {}, [shuffleInput, ' 随机播放']),
  ]);

  const members = el('ul', { className: 'members' });
  playlist.items.forEach((id, index) => {
    const wallpaper = wallpaperById.get(id);
    if (!wallpaper) {
      members.appendChild(renderMissingMember(playlist, index));
      return;
    }
    const isWork = wallpaper.type === 'Work';
    const pageCount = isWork ? workPageCount(wallpaper) : 0;
    let thumb;
    if (isWork) {
      // Work 没有 relPath/size 也别崩：封面走 cover.url，没有就用占位
      const cover = coverUrl(wallpaper);
      thumb = cover
        ? el('img', { className: 'mini', loading: 'lazy', src: cover, alt: '' })
        : el('div', { className: 'mini-video', text: '作品' });
    } else if (wallpaper.type === 'Video') {
      thumb = el('div', { className: 'mini-video', text: extOf(wallpaper.name) || '视频' });
    } else {
      thumb = el('img', { className: 'mini', loading: 'lazy', src: fileUrl(wallpaper), alt: '' });
    }
    const memberPath = isWork
      ? [wallpaper.source || '', wallpaper.author || ''].filter(Boolean).join(' · ') || wallpaper.relPath || '作品'
      : wallpaper.relPath || '';
    const memberName = isWork ? workTitle(wallpaper) : wallpaper.name || '';
    const member = el('li', { className: 'member' }, [
      el('span', { className: 'idx', text: String(index + 1) }),
      thumb,
      el('span', { className: 'info' }, [
        el('span', { className: 'm-name-row' }, [
          el('span', { className: 'm-name', text: memberName }),
          isWork ? el('span', { className: 'work-count-badge', title: `共 ${pageCount} 页`, text: `×${pageCount}` }) : null,
        ]),
        el('span', { className: 'm-path', text: memberPath }),
      ]),
      el('span', { className: 'm-ops' }, [
        moveButton(playlist, index, -1, '↑', '上移'),
        moveButton(playlist, index, 1, '↓', '下移'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          text: '移除',
          onclick: () => removeMember(playlist, index),
        }),
      ]),
    ]);
    members.appendChild(member);
  });

  box.append(head, settingsRow);
  if (playlist.items.length === 0) {
    box.appendChild(el('p', { className: 'empty', text: '这个播放列表还没有成员。点「从壁纸添加」去网格里勾选。' }));
  } else {
    box.appendChild(members);
  }
  if (expanded.missingCount) {
    box.appendChild(
      el('p', {
        className: 'missing-tip',
        text: `有 ${expanded.missingCount} 个成员不在当前壁纸索引里（可能未扫描或文件已删除），已在列表中标记。`,
      }),
    );
  }
}

function renderMissingMember(playlist, index) {
  const id = playlist.items[index];
  return el('li', { className: 'member missing' }, [
    el('span', { className: 'idx', text: String(index + 1) }),
    el('div', { className: 'mini-video', text: '缺失' }),
    el('span', { className: 'info' }, [
      el('span', { className: 'm-name', text: `未找到壁纸 ${id}` }),
      el('span', { className: 'm-path', text: '重新扫描后再试' }),
    ]),
    el('span', { className: 'm-ops' }, [
      moveButton(playlist, index, -1, '↑', '上移'),
      moveButton(playlist, index, 1, '↓', '下移'),
      el('button', { type: 'button', class: 'btn btn-ghost', text: '移除', onclick: () => removeMember(playlist, index) }),
    ]),
  ]);
}

function moveButton(playlist, index, delta, label, title) {
  const target = index + delta;
  const disabled = target < 0 || target >= playlist.items.length;
  const button = el('button', { type: 'button', class: 'btn btn-ghost', text: label, title, 'aria-label': title });
  button.disabled = disabled;
  button.addEventListener('click', () => moveMember(playlist, index, delta));
  return button;
}

async function saveItems(playlist, items) {
  await apiFetch(`/api/playlists/${encodeURIComponent(playlist.id)}/items`, { method: 'PUT', body: { items } });
  await loadPlaylists();
}

function moveMember(playlist, index, delta) {
  const ids = [...playlist.items];
  const target = index + delta;
  if (target < 0 || target >= ids.length) return;
  const [moved] = ids.splice(index, 1);
  ids.splice(target, 0, moved);
  saveItems(playlist, ids).catch(reportError);
}

function removeMember(playlist, index) {
  const ids = [...playlist.items];
  ids.splice(index, 1);
  saveItems(playlist, ids).catch(reportError);
}

async function patchSettings(playlist, settings) {
  await apiFetch(`/api/playlists/${encodeURIComponent(playlist.id)}`, { method: 'PATCH', body: { settings } });
  await loadPlaylists();
  toast('设置已保存', 'ok');
}

async function renamePlaylist(playlist) {
  const name = await askText('重命名播放列表', '新名称：', playlist.name);
  if (name === null) return;
  await apiFetch(`/api/playlists/${encodeURIComponent(playlist.id)}`, { method: 'PATCH', body: { name } });
  await loadPlaylists();
  toast('已重命名', 'ok');
}

async function deletePlaylist(playlist) {
  if (!window.confirm(`确定删除播放列表「${playlist.name}」？只删列表，不删壁纸文件。`)) return;
  await apiFetch(`/api/playlists/${encodeURIComponent(playlist.id)}`, { method: 'DELETE' });
  if (state.activePlaylistId === playlist.id) state.activePlaylistId = null;
  if (state.addTargetId === playlist.id) state.addTargetId = null;
  await loadPlaylists();
  toast('已删除', 'ok');
}

/** 从详情页点“从壁纸添加”：切到网格并预选目标 */
function startAddMembers(playlist) {
  state.addTargetId = playlist.id;
  clearSelection();
  showView('wallpapers');
  showHint(`正在为「${playlist.name}」挑选壁纸：在网格里勾选，再点底部的「加入播放列表」。`, 0);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------------------------------------------------------------- 视图切换

function showView(view) {
  state.view = view;
  $('view-wallpapers').hidden = view !== 'wallpapers';
  $('view-playlists').hidden = view !== 'playlists';
  if ($('view-subscriptions')) $('view-subscriptions').hidden = view !== 'subscriptions';
  $('btn-playlists').classList.toggle('btn-primary', view === 'playlists');
  $('btn-playlists').setAttribute('aria-pressed', view === 'playlists' ? 'true' : 'false');
  if ($('btn-subscriptions')) {
    $('btn-subscriptions').classList.toggle('btn-primary', view === 'subscriptions');
    $('btn-subscriptions').setAttribute('aria-pressed', view === 'subscriptions' ? 'true' : 'false');
  }
  if (view === 'wallpapers') {
    hideHint();
    // 从订阅页切回主页：若之前保存后刷新失败/保存期间未刷新成功（dirty）则补刷；不阻塞视图切换
    if (state.libraryRefresh.dirty || state.libraryRefresh.running) ensureLibraryFresh().catch(() => {});
  }
}

// ---------------------------------------------------------------- 设置

function openSettings() {
  const config = state.config;
  if (!config) return;
  const scope = $('settings-profile');
  if (scope) {
    scope.textContent = `当前 Profile：${profileLabel(currentProfile())}。壁纸库（roots）与扫描上限只作用于当前 Profile；服务器名称/端口为全局设置。`;
  }
  $('cfg-name').value = config.server.name;
  $('cfg-port').value = String(config.server.port);
  $('cfg-maxfiles').value = String(config.scan.maxFiles);
  $('settings-error').hidden = true;
  const editor = $('roots-editor');
  editor.textContent = '';
  for (const root of config.roots) editor.appendChild(rootRow(root));
  $('dlg-settings').showModal();
  if ($('net-proxy-section')) {
    // 全局代理独立于当前 Profile；每次打开对话框重新读取，避免显示过期状态
    loadNetworkSettings().catch((err) => {
      setNetworkProxyResult(`读取代理设置失败：${err.message || '请稍后重试'}`, 'error');
    });
  }
}

function rootRow(root = { id: '', label: '', path: '' }) {
  const row = el('div', { className: 'root-row' }, [
    el('input', { type: 'text', value: root.id, placeholder: 'id', 'aria-label': 'root id', maxlength: '32' }),
    el('input', { type: 'text', value: root.label, placeholder: '名称', 'aria-label': 'root 名称', maxlength: '64' }),
    el('input', { type: 'text', value: root.path, placeholder: '/wallpapers', 'aria-label': 'root 路径' }),
  ]);
  const remove = el('button', { type: 'button', class: 'btn btn-ghost', text: '✕', title: '移除这个壁纸库', 'aria-label': '移除壁纸库' });
  remove.addEventListener('click', () => row.remove());
  row.appendChild(remove);
  return row;
}

async function saveSettings() {
  const rows = [...$('roots-editor').querySelectorAll('.root-row')];
  const roots = rows.map((row) => {
    const inputs = row.querySelectorAll('input');
    return {
      id: inputs[0].value.trim(),
      label: inputs[1].value.trim(),
      path: inputs[2].value.trim(),
    };
  });
  const payload = {
    server: {
      name: $('cfg-name').value.trim(),
      port: Number($('cfg-port').value),
    },
    roots,
    scan: { maxFiles: Number($('cfg-maxfiles').value) },
  };

  try {
    state.config = await apiFetch('/api/config', { method: 'PUT', body: payload });
  } catch (err) {
    $('settings-error').textContent = err.message;
    $('settings-error').hidden = false;
    return;
  }

  $('dlg-settings').close();
  $('server-name').textContent = state.config.server.name;
  renderRootFilter();
  await Promise.all([loadWallpapers(), loadPlaylists(), loadHealth()]);
  toast('设置已保存，并已重新扫描', 'ok');
}

// ---------------------------------------------------------------- R53 全局出网代理设置

/** 已保存的代理安全视图（绝不保存/显示明文密码） */
let networkSettingsView = null;
let networkProxyBusy = false;

function networkProxyUrlForDisplay(s) {
  if (!s || !s.host || !s.port) return '';
  const host = String(s.host).includes(':') ? `[${s.host}]` : s.host;
  return `${s.scheme || 'http'}://${host}:${s.port}`;
}

function applyNetworkSettings(s) {
  networkSettingsView = s || null;
  const enabled = $('net-proxy-enabled');
  if (!enabled) return;
  enabled.checked = !!s?.enabled;
  $('net-proxy-url').value = networkProxyUrlForDisplay(s);
  $('net-proxy-username').value = s?.username || '';
  $('net-proxy-noProxy').value = s?.noProxy || '';
  const pwd = $('net-proxy-password');
  pwd.value = '';
  pwd.placeholder = s?.hasPassword ? '已保存（留空保持不变）' : '未设置（可选）';
  const clear = $('net-proxy-clear-password');
  clear.checked = false;
  pwd.disabled = false;
  const clearRow = $('net-proxy-clear-row');
  if (clearRow) clearRow.hidden = !s?.hasPassword;
  const result = $('net-proxy-result');
  if (result) { result.hidden = true; result.textContent = ''; result.className = 'net-proxy-result'; }
  const status = $('net-proxy-status');
  if (status) {
    if (s?.host && s?.port) {
      const sourceNote = s.source === 'env' ? '（来自环境变量；在此保存后以 WebUI 设置为准）' : '';
      status.textContent = `当前保存：${s.proxyUrlMasked || networkProxyUrlForDisplay(s)} · ${s.enabled ? '已启用' : '未启用'}${sourceNote}`;
    } else {
      status.textContent = '当前未配置代理（来源请求直连）。';
    }
  }
}

async function loadNetworkSettings() {
  if (!$('net-proxy-section')) return null;
  const s = await apiFetch('/api/network-settings');
  applyNetworkSettings(s);
  return s;
}

function networkProxyFormBody() {
  const url = $('net-proxy-url').value.trim();
  const body = {
    enabled: $('net-proxy-enabled').checked,
    proxyUrl: url,
    noProxy: $('net-proxy-noProxy').value.trim(),
  };
  const pwd = $('net-proxy-password').value;
  const clear = $('net-proxy-clear-password').checked;
  const urlHasCreds = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url);
  const username = $('net-proxy-username').value;
  // 若用户直接把 user:pass@ 写进地址栏，用户名/密码以 URL 为准；仅在单独字段有值时才覆盖
  if (!urlHasCreds) {
    if (username !== '') body.username = username;
    else if (networkSettingsView?.username) body.username = ''; // 清空已保存的用户名 → 同时清除密码
  } else if (username !== '') body.username = username;
  if (pwd !== '') body.password = pwd;
  if (clear) body.clearPassword = true;
  return body;
}

function setNetworkProxyBusy(busy) {
  networkProxyBusy = !!busy;
  for (const id of ['btn-net-proxy-save', 'btn-net-proxy-test']) {
    const btn = $(id);
    if (btn) btn.disabled = networkProxyBusy;
  }
}

function setNetworkProxyResult(text, kind) {
  const box = $('net-proxy-result');
  if (!box) return;
  box.hidden = false;
  box.className = `net-proxy-result${kind ? ` ${kind}` : ''}`;
  box.textContent = text;
}

async function saveNetworkProxy() {
  if (networkProxyBusy) return;
  setNetworkProxyBusy(true);
  setNetworkProxyResult('正在保存代理设置…', '');
  try {
    const s = await apiFetch('/api/network-settings', { method: 'PUT', body: networkProxyFormBody() });
    applyNetworkSettings(s);
    setNetworkProxyResult(s.enabled ? `代理设置已保存并启用：${s.proxyUrlMasked}（后续来源请求立即生效）` : '代理设置已保存（当前未启用，来源请求直连）', 'ok');
  } catch (err) {
    setNetworkProxyResult(`保存失败：${err.message || '代理设置无效'}`, 'error');
  } finally {
    setNetworkProxyBusy(false);
  }
}

async function testNetworkProxy() {
  if (networkProxyBusy) return;
  setNetworkProxyBusy(true);
  setNetworkProxyResult('正在测试连接（经代理探测目标站点）…', '');
  try {
    const res = await apiFetch('/api/network-settings/test', { method: 'POST', body: networkProxyFormBody() });
    if (res && res.ok) {
      const ms = Number.isFinite(res.ms) ? `，耗时 ${res.ms} ms` : '';
      setNetworkProxyResult(`连接成功：代理可用${res.viaProxy ? '（经代理 CONNECT/握手）' : ''}${ms}`, 'ok');
    } else {
      const code = res?.errorCode ? `（${res.errorCode}）` : '';
      const ms = Number.isFinite(res?.ms) ? `，耗时 ${res.ms} ms` : '';
      setNetworkProxyResult(`连接失败${code}：${res?.error || '未知错误'}${ms}`, 'error');
    }
  } catch (err) {
    setNetworkProxyResult(`测试失败：${err.message || '请求错误'}`, 'error');
  } finally {
    setNetworkProxyBusy(false);
  }
}

// ---------------------------------------------------------------- 事件绑定

function bindEvents() {
  // 搜索：输入防抖 + 回车立即
  let searchTimer = 0;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query.q = $('search').value.trim();
      state.query.page = 1;
      loadWallpapers().catch(reportError);
    }, 320);
  });
  $('search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      clearTimeout(searchTimer);
      state.query.q = $('search').value.trim();
      state.query.page = 1;
      loadWallpapers().catch(reportError);
    }
  });

  $('type-filter').addEventListener('change', () => {
    state.query.type = $('type-filter').value;
    state.query.page = 1;
    loadWallpapers().catch(reportError);
  });

  $('root-filter').addEventListener('change', () => {
    state.query.root = $('root-filter').value;
    state.query.page = 1;
    loadWallpapers().catch(reportError);
  });

  $('btn-prev').addEventListener('click', () => {
    if (state.query.page <= 1) return;
    state.query.page -= 1;
    loadWallpapers().catch(reportError);
  });

  $('btn-next').addEventListener('click', () => {
    state.query.page += 1;
    loadWallpapers().catch(reportError);
  });

  $('btn-rescan').addEventListener('click', async () => {
    const button = $('btn-rescan');
    button.disabled = true;
    const original = button.textContent;
    button.textContent = '扫描中…';
    try {
      const result = await apiFetch('/api/scan', { method: 'POST' });
      await Promise.all([loadWallpapers(), loadPlaylists(), loadHealth()]);
      toast(
        `扫描完成：${result.scanned} 张（新增 ${result.added}，移除 ${result.removed}），耗时 ${result.durationMs}ms${
          result.truncated ? '，已达上限截断' : ''
        }`,
        'ok',
      );
    } catch (err) {
      reportError(err);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  });

  // R56：全局保存提示条（非模态 popover，不抢焦点）与刷新失败重试
  if ($('btn-saved-toast-view')) $('btn-saved-toast-view').addEventListener('click', () => { viewSavedToastTarget().catch(reportError); });
  if ($('btn-saved-toast-close')) $('btn-saved-toast-close').addEventListener('click', () => hideSavedToast());
  // R59.2：选择条高度动态测量（ResizeObserver + resize/orientationchange/visualViewport）
  setupSelectionBarMetrics();
  // R59：下载队列抽屉 / 更新提示 / 批量删除确认 / 自动同步轮询
  if ($('btn-queue')) $('btn-queue').addEventListener('click', () => { if (state.queue.open) closeQueuePanel(); else openQueuePanel(); });
  if ($('btn-queue-close')) $('btn-queue-close').addEventListener('click', closeQueuePanel);
  if ($('queue-backdrop')) $('queue-backdrop').addEventListener('click', closeQueuePanel);
  if ($('btn-queue-cancel-all')) $('btn-queue-cancel-all').addEventListener('click', async () => {
    try { const r = await apiFetch('/api/works-save-queue/cancel-all', { method: 'POST', body: {} }); toast(r.canceled > 0 ? `已取消 ${r.canceled} 个排队任务` : '没有排队中的任务', r.canceled > 0 ? 'ok' : ''); await pollQueue({ forceRefresh: true }); } catch (err) { toast(`取消失败：${queueErrorText(err)}`, 'error'); }
  });
  if ($('btn-library-updated-view')) $('btn-library-updated-view').addEventListener('click', () => { viewLibraryUpdatedLatest().catch(reportError); });
  if ($('btn-library-updated-close')) $('btn-library-updated-close').addEventListener('click', () => hideLibraryUpdatedToast());
  if ($('btn-delete-selected')) $('btn-delete-selected').addEventListener('click', openDeleteSelectedDialog);
  if ($('btn-delete-cancel')) $('btn-delete-cancel').addEventListener('click', () => $('dlg-delete-wallpapers')?.close());
  if ($('btn-delete-confirm')) $('btn-delete-confirm').addEventListener('click', () => { confirmDeleteSelected().catch(reportError); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && state.queue.open) { event.preventDefault(); closeQueuePanel(); } });
  if ($('btn-library-refresh-retry')) $('btn-library-refresh-retry').addEventListener('click', () => { retryLibraryRefresh(); });

  $('btn-settings').addEventListener('click', openSettings);
  $('btn-add-root').addEventListener('click', () => $('roots-editor').appendChild(rootRow()));
  if ($('btn-net-proxy-save')) $('btn-net-proxy-save').addEventListener('click', () => saveNetworkProxy().catch(reportError));
  if ($('btn-net-proxy-test')) $('btn-net-proxy-test').addEventListener('click', () => testNetworkProxy().catch(reportError));
  if ($('net-proxy-clear-password')) {
    $('net-proxy-clear-password').addEventListener('change', () => {
      const clear = $('net-proxy-clear-password').checked;
      const pwd = $('net-proxy-password');
      if (clear) { pwd.value = ''; pwd.disabled = true; } else pwd.disabled = false;
    });
  }
  const netProxyUrl = $('net-proxy-url');
  if (netProxyUrl) {
    netProxyUrl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        // 地址输入回车不要提交整个设置表单（顶层保存会关闭对话框）
        event.preventDefault();
        testNetworkProxy().catch(reportError);
      }
    });
  }

  // R33b：Profile 选择器（只影响本浏览器）+ 管理对话框
  $('profile-select').addEventListener('change', () => {
    switchProfile($('profile-select').value).catch(reportError);
  });
  $('btn-profiles').addEventListener('click', () => {
    openProfilesDialog().catch(reportError);
  });
  $('btn-profiles-close').addEventListener('click', () => $('dlg-profiles').close());
  $('dlg-profiles').addEventListener('close', () => showProfilesError(''));
  $('btn-profile-create').addEventListener('click', () => {
    createProfileFromDialog().catch(reportError);
  });
  $('profile-new-name').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      createProfileFromDialog().catch(reportError);
    }
  });

  $('form-settings').addEventListener('submit', (event) => {
    // 取消按钮交给 dialog 默认关闭行为
    if (event.submitter && event.submitter.value === 'cancel') return;
    event.preventDefault();
    saveSettings().catch(reportError);
  });

  $('btn-playlists').addEventListener('click', () => {
    if (state.view === 'playlists') {
      showView('wallpapers');
    } else {
      showView('playlists');
      loadPlaylists().catch(reportError);
    }
  });

  $('server-name').addEventListener('click', () => showView('wallpapers'));

  $('btn-new-playlist').addEventListener('click', async () => {
    const name = await askText('新建播放列表', '名称：', '');
    if (name === null) return;
    try {
      const playlist = await apiFetch('/api/playlists', { method: 'POST', body: { name } });
      state.activePlaylistId = playlist.id;
      showView('playlists');
      await loadPlaylists();
      toast('已创建', 'ok');
    } catch (err) {
      reportError(err);
    }
  });

  $('btn-add-selected').addEventListener('click', () => {
    addSelectedToPlaylist($('add-target').value).catch(reportError);
  });

  $('btn-new-from-selected').addEventListener('click', async () => {
    const name = await askText('新建播放列表并加入', '名称：', '');
    if (name === null) return;
    try {
      await createPlaylistWithItems(name, [...state.selected]);
      showView('playlists');
      toast('已创建并加入', 'ok');
    } catch (err) {
      reportError(err);
    }
  });

  $('btn-clear-selection').addEventListener('click', clearSelection);

  $('add-target').addEventListener('change', () => {
    state.addTargetId = $('add-target').value || null;
  });

  $('btn-preview-close').addEventListener('click', () => $('dlg-preview').close());
  $('dlg-preview').addEventListener('close', () => {
    $('preview-body').textContent = '';
  });
  // 点预览对话框空白处也能关闭（内容区不拦截）
  $('dlg-preview').addEventListener('click', (event) => {
    if (event.target === $('dlg-preview')) $('dlg-preview').close();
  });

  // 作品画廊：关闭时清空页面缩略图（释放视频节点）
  $('btn-work-close').addEventListener('click', () => $('dlg-work').close());
  $('dlg-work').addEventListener('close', () => {
    $('work-pages').textContent = '';
  });
  $('dlg-work').addEventListener('click', (event) => {
    if (event.target === $('dlg-work')) $('dlg-work').close();
  });

  // R56：窗口切回前台/标签可见时，若壁纸库 dirty（之前刷新失败或保存后未刷新成功）则补刷
  window.addEventListener('focus', () => {
    if (state.libraryRefresh.dirty) ensureLibraryFresh().catch(() => {});
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (state.libraryRefresh.dirty) ensureLibraryFresh().catch(() => {});
      // R59：回前台立即轻量同步库版本 + 队列；隐藏时暂停定时轮询
      state.librarySync.timer = setTimeout(() => { pollLibraryRevision().catch(() => {}); }, 50);
      state.queue.timer = setTimeout(() => { pollQueue().catch(() => {}); }, 60);
    } else {
      clearTimeout(state.librarySync.timer); clearTimeout(state.queue.timer);
    }
  });

  // 「/」快速聚焦搜索框
  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== $('search')) {
      const dialogOpen = document.querySelector('dialog[open]');
      if (!dialogOpen) {
        event.preventDefault();
        $('search').focus();
      }
    }
  });
}

// ---------------------------------------------------------------- 启动

async function init() {
  bindEvents();
  try {
    // 先取 profile 列表（无 profile 上下文），校正本地保存的选择（不存在 → default），再加载数据
    await loadProfiles();
    await reloadAllData();
    // R59：启动队列轻量轮询（活动 ~0.9s / 空闲 5s）与库 revision 自动同步（~2.8s；hidden 暂停）
    state.queue.timer = setTimeout(() => { pollQueue().catch(() => {}); }, 600);
    scheduleLibrarySync(2800);
  } catch (err) {
    reportError(err);
    $('server-stat').textContent = '连接服务端失败';
  }
}

init();
