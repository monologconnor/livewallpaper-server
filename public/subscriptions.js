'use strict';

// 多来源订阅 WebUI（Pixiv 用户 + Kemono 创作者；原生 JS；配合 app.js 的 state/apiFetch/$/el/appendQueryParams）。
// 说明：喜欢 = 保存到当前 Profile 壁纸库（本地落盘），不写来源站点收藏；缩略图/头像全部走服务端代理，
// 浏览器不直连上游、不接触 Cookie；R-18 卡片默认不加载封面，用户点击「显示封面」后才请求带 includeR18=1 的 URL。
// 来源名称/识别/支持的服务全部来自服务端 /api/sources 与 /api/subscriptions/parse，不在 UI 写死来源列表。

const subState = {
  items: [],
  activeId: null,
  /** R61.10：站点筛选值 `${source}|${service}`（''=全部）；刷新/启停保持，切换 Profile 重置 */
  siteFilter: '',
  /** R61.10：≤640px 手机订阅单面板 'list' | 'works'（桌面 CSS 忽略） */
  mobilePanel: 'list',
  sourceStatus: null,
  works: {
    items: [],
    total: 0,
    page: 1,
    pageSize: 24,
    hasMore: false,
    loading: false,
    error: null,
    subscription: null,
    r18Count: 0,
    stale: false,
  },
  workLoadToken: 0,
  hideR18: false,
  /** 当前订阅内搜索：输入框内容（含防抖中）与已应用 q（trim/≤100）；切订阅清空，刷新保留 */
  searchInput: '',
  searchQuery: '',
  searchTimer: 0,
  reveal: new Set(),
  addBusy: false,
  refreshBusy: false,
  /** 输入解析结果（POST /api/subscriptions/parse）：{ok, source, serviceName, target} 或 {ok:false, code} */
  detected: null,
  parseSeq: 0,
  parseTimer: 0,
  /** @type {Map<string, any>} sourceId -> 最近一次保存任务（public job） */
  workJobs: new Map(),
  /** @type {Map<string, string>} sourceId -> 'posting'（POST like 进行中） */
  pending: new Map(),
  /** @type {Map<string, any>} sourceId -> 错误 {code,message}（POST like 失败或任务失败） */
  likeErrors: new Map(),
  /** @type {Map<string, number>} jobId -> setTimeout id */
  jobTimers: new Map(),
  /** 作品详情灯箱：open/subId/work/index/loadSeq/opener/loading/error（不落盘、不自动 like） */
  preview: { open: false, subId: null, work: null, index: 0, loadSeq: 0, opener: null, loading: false, error: null },
  /** R56：sourceId -> 标题（保存任务完成时即使已切走列表，也能给出「已落盘到壁纸库：标题」） */
  workTitles: new Map(),
  /** R59：取消喜欢并清除确认/进行中状态 */
  unlikeClear: { busy: false, target: null },
};

const SUB_LABELS = {
  auth_required: '需要来源站点的登录凭证（请在服务端配置 PIXIV_COOKIE 或 KEMONO_COOKIE）',
  invalid_target: '订阅链接或 ID 格式不正确',
  invalid_post_url: '这是帖子链接；请填写创作者主页链接（或 service:userId）',
  unsupported_service: '不支持的 Kemono 服务',
  user_not_found: '未找到该 Pixiv 用户',
  creator_not_found: '未找到该 Kemono 创作者',
  already_subscribed: '已订阅该用户',
  source_unavailable: '服务端未启用该订阅来源',
  rate_limited: '来源站点请求过于频繁，请稍后重试',
  download_failed: '保存失败',
  disk_full: '磁盘空间不足，保存失败',
  no_library_root: '当前 Profile 没有可用的壁纸库（roots）',
  library_root_missing: '当前 Profile 的第一个壁纸库不存在',
  library_root_not_writable: '当前 Profile 的第一个壁纸库不可写',
  work_not_found: '作品不存在或已删除',
  unsupported_work: '该作品暂不支持保存',
  too_many_pages: '作品页数超过保存上限',
  work_dir_conflict: '目标目录已有其它作品，未覆盖',
  upstream_timeout: '来源站点请求超时，请稍后重试',
  upstream_error: '来源站点上游错误，请稍后重试',
  upstream_unreachable: '无法连接来源站点（请检查 NAS 出网/DNS，或到「设置 → 全局网络代理」检查代理设置）',
  proxy_unreachable: '无法连接代理服务器（请到「设置 → 全局网络代理」检查地址/端口/认证）',
  proxy_auth_failed: '代理认证失败（请到「设置 → 全局网络代理」检查用户名/密码）',
  proxy_timeout: '连接代理服务器超时（请检查代理地址/端口或稍后重试）',
  proxy_bad_response: '代理服务器响应异常（请确认代理类型与地址，或查看代理日志）',
  proxy_disabled: '未启用代理（来源请求直连）',
  upstream_bad_response: '来源站点响应格式异常',
  upstream_forbidden: '来源站点拒绝访问（请检查应用 UA/限速/代理出口或旧站 Cookie）',
  r18_not_allowed: 'R-18 内容需显式允许后查看/保存',
  preview_not_found: '该作品没有可预览的图片页',
  preview_load_failed: '原图页加载失败，请重试',
  invalid_page: '预览页序号不合法',
  cloudflare_blocked: 'Kemono 被 Cloudflare/访问策略拦截（可在服务端配置 KEMONO_COOKIE 或稍后重试）',
  save_queue_full: '保存队列已满，请稍后再试',
  subscription_disabled: '订阅已停用且尚无缓存',
  archive_too_large: '图包超过大小/解压限制，无法保存',
  archive_invalid: '图包已损坏或内容不安全，无法解压',
  archive_unsupported: '图包加密或使用了不支持的压缩格式（仅支持 zip/cbz 的 store/deflate）',
  archive_download_failed: '图包下载失败，请稍后重试',
  unsupported_archive: '暂不支持此压缩格式（仅支持 zip/cbz 图包；rar/7z 等不支持）',
};

const UNSUPPORTED_REASON_LABELS = {
  ugoira: '暂不支持保存动图（ugoira）',
  video_only: '暂不支持纯视频帖子',
  non_image_only: '暂不支持非图片帖子',
  unsupported_attachment: '暂不支持该附件类型',
  incomplete_pages: '页面不完整，暂不可保存',
  pages_unavailable: '页面不可用',
  too_many_pages: '页数超过保存上限',
  unsupported_archive: '仅支持 zip/cbz 图包（rar/7z 等不支持）',
  unknown: '暂不支持保存',
};

function unsupportedReasonText(work) {
  return UNSUPPORTED_REASON_LABELS[work?.unsupportedReason] || UNSUPPORTED_REASON_LABELS.unknown;
}

function subSourceBadgeText(source, serviceName, service) {
  if (source === 'kemono') return `Kemono · ${serviceName || service || 'Patreon'}`;
  if (source === 'pixiv') return 'Pixiv';
  return source || '订阅源';
}

function subSourceBadge(source, serviceName, service, extraClass = '') {
  return el('span', { className: `sub-source-badge${extraClass ? ` ${extraClass}` : ''}`, text: subSourceBadgeText(source, serviceName, service) });
}

function subTargetText(sub) {
  if (!sub) return '';
  if ((sub.source || 'pixiv') === 'kemono') return `${sub.serviceName || sub.service || 'patreon'} · ${sub.userId || sub.target}`;
  return `@${sub.target}`;
}

function subErrorMessage(err) {
  if (!err) return '操作失败';
  const code = err.code || err.error?.code || '';
  const msg = err.message || err.error?.message || '';
  const label = SUB_LABELS[code];
  if (label && msg && !msg.includes(label)) return `${label}：${msg}`;
  return msg || label || code || '操作失败';
}

function subDisplayName(sub) {
  if (!sub) return '';
  return sub.name || sub.displayName || `${sub.sourceName || sub.source || '订阅'} 用户 ${sub.target || ''}`;
}

function subAvatar(sub, extraClass = '') {
  const cls = `sub-avatar${extraClass ? ` ${extraClass}` : ''}`;
  const name = subDisplayName(sub);
  const initial = (name || sub.target || 'P').trim().slice(0, 1).toUpperCase();
  if (sub && sub.avatarUrl) {
    const img = el('img', { className: cls, src: proxySubUrl(sub.avatarUrl), alt: '', loading: 'lazy' });
    img.addEventListener('error', () => { img.replaceWith(el('span', { className: cls, 'aria-hidden': 'true', text: initial })); }, { once: true });
    return img;
  }
  return el('span', { className: cls, 'aria-hidden': 'true', text: initial });
}

function proxySubUrl(url) {
  return appendQueryParams(url, { profile: state.profile, token: state.token });
}

function subStatusText(sub) {
  if (!sub) return '';
  if (sub.syncState === 'syncing' || sub.state === 'syncing') return '同步中…';
  if (sub.lastError) {
    const e = sub.lastError;
    return `同步失败：${subErrorMessage({ code: e.code, message: e.message })}`;
  }
  if (sub.lastSyncAt) return `最近同步：${formatTime(sub.lastSyncAt)}`;
  return '尚未同步';
}

function subSiteKey(sub) {
  const source = String(sub?.source || 'pixiv').toLowerCase();
  const service = source === 'kemono' ? String(sub.service || 'patreon').toLowerCase() : '';
  return `${source}|${service}`;
}

function subVisibleItems() {
  if (!subState.siteFilter) return subState.items;
  return subState.items.filter((sub) => subSiteKey(sub) === subState.siteFilter);
}

function subSiteFilterLabel() {
  const sample = subState.items.find((sub) => subSiteKey(sub) === subState.siteFilter);
  return sample ? subSourceBadgeText(sample.source, sample.serviceName, sample.service) : subState.siteFilter;
}

/** R61.10：站点下拉选项完全由当前订阅动态生成（全部站点 + 实际出现的 source/service），不写死站点列表 */
function syncSubSiteFilter() {
  const sel = $('sub-site-filter');
  const groups = new Map();
  for (const sub of subState.items) {
    const key = subSiteKey(sub);
    if (!groups.has(key)) groups.set(key, subSourceBadgeText(sub.source, sub.serviceName, sub.service));
  }
  if (subState.siteFilter && !groups.has(subState.siteFilter)) subState.siteFilter = '';
  if (!sel) return;
  sel.textContent = '';
  sel.appendChild(el('option', { value: '', text: '全部站点' }));
  for (const [key, label] of groups) sel.appendChild(el('option', { value: key, text: label }));
  sel.value = subState.siteFilter;
  sel.disabled = subState.items.length === 0;
}

/** R61.10：≤640px 手机单面板切换；桌面仅切换无视觉影响的 class */
function setSubMobilePanel(panel) {
  subState.mobilePanel = panel === 'works' ? 'works' : 'list';
  const view = $('view-subscriptions');
  if (!view) return;
  view.classList.toggle('sub-panel-list', subState.mobilePanel !== 'works');
  view.classList.toggle('sub-panel-works', subState.mobilePanel === 'works');
}

function updateSubCounts() {
  const n = subState.items.length;
  if ($('subscription-count')) $('subscription-count').textContent = String(n);
  if ($('sub-count-label')) $('sub-count-label').textContent = subState.siteFilter ? `${subVisibleItems().length}/${n} 个订阅` : `${n} 个订阅`;
}

function renderSubEmptyMain(message) {
  if ($('sub-search-bar')) $('sub-search-bar').hidden = true;
  const empty = $('sub-works-empty');
  empty.textContent = message || '添加并选择一个订阅后，在这里浏览作品。';
  empty.hidden = false;
  const detail = $('sub-detail');
  detail.hidden = true;
  detail.textContent = '';
}

function renderSubList() {
  updateSubCounts();
  const ul = $('sub-ul');
  ul.textContent = '';
  const visibleItems = subVisibleItems();
  for (const sub of visibleItems) {
    const active = sub.id === subState.activeId;
    const mainBtn = el('button', { type: 'button', className: 'sub-row-main', 'aria-pressed': active ? 'true' : 'false' }, [
      subAvatar(sub),
      el('span', { className: 'sub-row-info' }, [
        el('span', { className: 'sub-row-title-line' }, [
          subSourceBadge(sub.source, sub.serviceName, sub.service, 'small'),
          el('span', { className: 'sub-row-name', text: subDisplayName(sub) }),
        ]),
        el('span', { className: 'sub-row-sub', text: `${subTargetText(sub)}${sub.name && sub.displayName ? ` · ${sub.displayName}` : ''}` }),
        el('span', { className: `sub-row-status${sub.lastError ? ' error' : ''}`, text: subStatusText(sub) }),
      ]),
    ]);
    mainBtn.addEventListener('click', () => {
      setSubMobilePanel('works');
      selectSubscription(sub.id).catch(reportError);
    });

    const toggle = el('input', { type: 'checkbox', 'aria-label': `启用订阅 ${subDisplayName(sub)}` });
    toggle.checked = sub.enabled !== false;
    toggle.addEventListener('change', () => { toggleSubscription(sub, toggle.checked).catch(reportError); });
    const switchLabel = el('label', { className: 'sub-switch', title: '启用/停用（停用后不再自动同步，已有缓存仍可浏览）' }, [toggle, '启用']);

    const del = el('button', { type: 'button', className: 'btn btn-ghost', text: '删除', 'aria-label': `删除订阅 ${subDisplayName(sub)}`, title: '删除订阅（不删除已保存到壁纸库的作品）' });
    del.addEventListener('click', (event) => { event.stopPropagation(); deleteSubscription(sub).catch(reportError); });

    ul.appendChild(el('li', {}, [el('div', { className: `sub-row${active ? ' active' : ''}`, dataset: { subId: sub.id } }, [mainBtn, el('span', { className: 'sub-row-ops' }, [switchLabel, del])])]));
  }
  $('sub-empty').hidden = subState.items.length > 0;
  const filterEmpty = $('sub-filter-empty');
  if (filterEmpty) {
    const noMatch = subState.items.length > 0 && visibleItems.length === 0;
    filterEmpty.hidden = !noMatch;
    if (noMatch) filterEmpty.textContent = `当前站点「${subSiteFilterLabel()}」没有匹配的订阅，请选择其他站点或「全部站点」。`;
  }
}

async function selectSubscription(id) {
  if (subState.activeId === id && state.view === 'subscriptions') return;
  if (subState.preview.open) closeSubWorkModal({ restoreFocus: false });
  clearTimeout(subState.searchTimer);
  subState.searchInput = '';
  subState.searchQuery = '';
  const si = $('sub-search-input'); if (si) si.value = '';
  subState.activeId = id;
  subState.reveal.clear();
  subState.hideR18 = false;
  subState.workJobs.clear();
  subState.likeErrors.clear();
  renderSubList();
  await loadSubWorks({ reset: true });
}

async function loadSubscriptions() {
  const payload = await apiFetch('/api/subscriptions');
  if (!payload || !Array.isArray(payload.items)) return;
  subState.items = payload.items;
  subState.sourceStatus = payload.sourceStatus || null;
  // R61.10：重建站点选项并保留当前筛选（选项已不存在时回落全部）；当前选中被筛选隐藏时自动选首个可见项
  syncSubSiteFilter();
  const visible = subVisibleItems();
  if (!visible.some((s) => s.id === subState.activeId)) {
    if (subState.preview.open) closeSubWorkModal({ restoreFocus: false });
    clearTimeout(subState.searchTimer);
    subState.searchInput = '';
    subState.searchQuery = '';
    const si = $('sub-search-input'); if (si) si.value = '';
    subState.activeId = visible.length > 0 ? visible[0].id : null;
    subState.reveal.clear();
    subState.hideR18 = false;
    subState.workJobs.clear();
    subState.likeErrors.clear();
  }
  if (!subState.activeId) setSubMobilePanel('list');
  renderSubList();
  if (state.view === 'subscriptions') {
    if (!subState.activeId) {
      subState.workLoadToken += 1;
      subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: false, error: null, subscription: null, r18Count: 0, stale: false };
      renderSubEmptyMain(subState.siteFilter && subState.items.length > 0 ? '当前站点没有匹配的订阅，请选择其他站点或「全部站点」' : (subState.items.length > 0 ? '选择左侧订阅查看作品' : '添加一个订阅后，在这里浏览作品。'));
    } else if (!subState.works.loading) {
      await loadSubWorks({ reset: true });
    }
  }
}

/** R61.10：切换站点筛选；若当前订阅被隐藏则自动选中首个可见项，无可见项显示空态（不请求不存在的订阅） */
async function applySubSiteFilter(value) {
  subState.siteFilter = value || '';
  const sel = $('sub-site-filter');
  if (sel) sel.value = subState.siteFilter;
  const visible = subVisibleItems();
  if (!visible.some((s) => s.id === subState.activeId)) {
    if (visible.length > 0) {
      await selectSubscription(visible[0].id);
    } else {
      if (subState.preview.open) closeSubWorkModal({ restoreFocus: false });
      clearTimeout(subState.searchTimer);
      subState.searchInput = '';
      subState.searchQuery = '';
      const si = $('sub-search-input'); if (si) si.value = '';
      subState.activeId = null;
      subState.workLoadToken += 1;
      subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: false, error: null, subscription: null, r18Count: 0, stale: false };
      renderSubList();
      if (state.view === 'subscriptions') renderSubEmptyMain('当前站点没有匹配的订阅，请选择其他站点或「全部站点」');
    }
  } else {
    renderSubList();
    if (state.view === 'subscriptions') renderSubDetail();
  }
}

async function openSubscriptionsView() {
  // R61.10：每次打开订阅页，手机端先显示订阅列表面板（含站点筛选）
  setSubMobilePanel('list');
  try {
    await loadSubscriptions();
  } catch (err) {
    renderSubEmptyMain(`加载订阅失败：${subErrorMessage(err)}`);
    reportError(err);
  }
}

function clearSubPollTimers() {
  for (const timer of subState.jobTimers.values()) clearTimeout(timer);
  subState.jobTimers.clear();
}

function resetSubscriptionsUi() {
  if (subState.preview?.open) closeSubWorkModal({ restoreFocus: false });
  clearTimeout(subState.searchTimer);
  subState.searchInput = '';
  subState.searchQuery = '';
  if ($('sub-search-input')) $('sub-search-input').value = '';
  if ($('sub-search-bar')) $('sub-search-bar').hidden = true;
  if ($('sub-search-info')) { $('sub-search-info').hidden = true; $('sub-search-info').textContent = ''; }
  clearSubPollTimers();
  subState.workLoadToken += 1;
  subState.items = [];
  subState.activeId = null;
  subState.siteFilter = '';
  subState.sourceStatus = null;
  subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: false, error: null, subscription: null, r18Count: 0, stale: false };
  subState.hideR18 = false;
  subState.reveal.clear();
  subState.workJobs.clear();
  subState.pending.clear();
  subState.likeErrors.clear();
  subState.workTitles.clear();
  subState.unlikeClear = { busy: false, target: null };
  subState.addBusy = false;
  subState.refreshBusy = false;
  subState.detected = null;
  subState.parseSeq += 1;
  clearTimeout(subState.parseTimer);
  if ($('sub-detected')) { $('sub-detected').hidden = true; $('sub-detected').textContent = ''; }
  if ($('sub-ul')) $('sub-ul').textContent = '';
  if ($('sub-detail')) { $('sub-detail').hidden = true; $('sub-detail').textContent = ''; }
  if ($('sub-works-empty')) { $('sub-works-empty').hidden = false; $('sub-works-empty').textContent = '添加并选择一个订阅后，在这里浏览作品。'; }
  if ($('sub-filter-empty')) { $('sub-filter-empty').hidden = true; $('sub-filter-empty').textContent = '当前站点没有匹配的订阅。'; }
  setSubMobilePanel('list');
  syncSubSiteFilter();
  updateSubCounts();
}

async function loadSubWorks({ reset = false } = {}) {
  const id = subState.activeId;
  if (!id) { renderSubEmptyMain('选择左侧订阅查看作品'); return; }
  const profile = state.profile;
  const token = ++subState.workLoadToken;
  const page = reset ? 1 : subState.works.page + 1;
  if (reset) {
    subState.works = { items: [], total: 0, unfilteredTotal: 0, query: subState.searchQuery || '', page: 1, pageSize: 24, hasMore: false, loading: true, error: null, subscription: subState.items.find((s) => s.id === id) || null, r18Count: 0, stale: false };
    renderSubDetail();
  } else {
    subState.works.loading = true;
    renderSubPagerState();
  }
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pageSize', '24');
  if (subState.hideR18) params.set('hideR18', '1');
  if (subState.searchQuery) params.set('q', subState.searchQuery);
  try {
    const payload = await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}/works?${params.toString()}`);
    if (token !== subState.workLoadToken || profile !== state.profile) return;
    const incoming = Array.isArray(payload.items) ? payload.items : [];
    subState.works = {
      items: reset ? incoming : [...subState.works.items, ...incoming],
      total: payload.total || 0,
      unfilteredTotal: payload.unfilteredTotal !== undefined ? payload.unfilteredTotal : (payload.total || 0),
      query: typeof payload.query === 'string' ? payload.query : subState.searchQuery,
      page: payload.page || page,
      pageSize: payload.pageSize || 24,
      hasMore: !!payload.hasMore,
      loading: false,
      error: payload.error || null,
      subscription: payload.subscription || subState.works.subscription,
      r18Count: payload.r18Count || 0,
      stale: payload.stale === true,
    };
    if (payload.subscription) {
      const idx = subState.items.findIndex((s) => s.id === id);
      if (idx >= 0) subState.items[idx] = payload.subscription;
    }
    // 清理已不在列表中的本地任务/错误（例如切换隐藏 R-18 后）
    const visibleIds = new Set(subState.works.items.map((w) => w.sourceId));
    for (const sid of [...subState.workJobs.keys()]) if (!visibleIds.has(sid)) subState.workJobs.delete(sid);
    renderSubList();
    renderSubDetail();
  } catch (err) {
    if (token !== subState.workLoadToken || profile !== state.profile) return;
    subState.works.loading = false;
    subState.works.error = { code: err.code || '', message: err.message || '加载作品失败' };
    if (reset) subState.works.items = [];
    renderSubDetail();
  }
}

function subBanner(message, { info = false, retry = null } = {}) {
  const box = el('div', { className: `sub-banner${info ? ' info' : ''}`, role: info ? 'status' : 'alert' }, [el('span', { text: message })]);
  if (retry) {
    const btn = el('button', { type: 'button', className: 'btn', text: '重试' });
    btn.addEventListener('click', retry);
    box.appendChild(btn);
  }
  return box;
}

function renderSubPagerState() {
  const btn = $('btn-sub-load-more');
  if (btn) {
    btn.disabled = subState.works.loading;
    btn.textContent = subState.works.loading ? '加载中…' : '加载更多';
  }
}

function updateSubSearchUi() {
  const bar = $('sub-search-bar');
  const input = $('sub-search-input');
  const clear = $('btn-sub-search-clear');
  const info = $('sub-search-info');
  const hasSub = !!subState.items.find((s) => s.id === subState.activeId);
  if (bar) bar.hidden = !hasSub;
  if (!hasSub) {
    if (info) { info.hidden = true; info.textContent = ''; }
    return;
  }
  if (input && input.value !== subState.searchInput) input.value = subState.searchInput;
  if (clear) clear.hidden = !subState.searchInput;
  const w = subState.works || {};
  const activeQuery = w.query || subState.searchQuery || '';
  if (!info) return;
  if (!activeQuery) {
    info.hidden = true;
    info.textContent = '';
    return;
  }
  info.hidden = false;
  if (w.loading && (!Array.isArray(w.items) || w.items.length === 0)) {
    info.textContent = `正在搜索“${activeQuery}”…`;
  } else if (w.error && (!Array.isArray(w.items) || w.items.length === 0)) {
    info.textContent = `搜索“${activeQuery}”失败，可重试`;
  } else {
    const shown = Array.isArray(w.items) ? w.items.length : 0;
    const total = Number(w.total) || 0;
    info.textContent = `找到 ${total} 个作品` + (shown < total ? ` · 已显示 ${shown} / ${total}` : '');
  }
}

function applySubSearch(raw) {
  const q = String(raw ?? '').trim().slice(0, 100);
  if (!subState.activeId) return;
  subState.searchQuery = q;
  loadSubWorks({ reset: true }).catch(reportError);
}

function clearSubSearch({ focusInput = false } = {}) {
  clearTimeout(subState.searchTimer);
  subState.searchInput = '';
  subState.searchQuery = '';
  const input = $('sub-search-input');
  if (input) input.value = '';
  if (subState.activeId) loadSubWorks({ reset: true }).catch(reportError);
  if (focusInput) {
    setTimeout(() => { const inp = $('sub-search-input'); if (inp) { try { inp.focus({ preventScroll: true }); } catch { /* ignore */ } } }, 0);
  }
}

function renderSubDetail() {
  const detail = $('sub-detail');
  const empty = $('sub-works-empty');
  const sub = subState.items.find((s) => s.id === subState.activeId);
  if (!sub) { renderSubEmptyMain(); return; }
  empty.hidden = true;
  detail.hidden = false;
  detail.textContent = '';

  const head = el('div', { className: 'sub-head' }, [
    el('div', { className: 'sub-head-main' }, [
      subAvatar(sub),
      el('div', { className: 'sub-head-title' }, [
        el('h3', {}, [subSourceBadge(sub.source, sub.serviceName, sub.service, 'small'), ' ', subDisplayName(sub)]),
        el('div', { className: 'sub-head-sub', text: `${subTargetText(sub)}${sub.displayName ? ` · ${sub.displayName}` : ''} · ${subStatusText(sub)}` }),
      ]),
    ]),
    el('div', { className: 'sub-head-actions' }, [
      (() => {
        const cb = el('input', { type: 'checkbox', 'aria-label': '隐藏 R-18 作品' });
        cb.checked = subState.hideR18;
        cb.addEventListener('change', () => { subState.hideR18 = cb.checked; loadSubWorks({ reset: true }).catch(reportError); });
        return el('label', { className: 'sub-check' }, [cb, '隐藏 R-18']);
      })(),
      (() => {
        const btn = el('button', { type: 'button', className: 'btn', text: subState.refreshBusy ? '刷新中…' : '刷新作品' });
        btn.disabled = subState.refreshBusy;
        btn.addEventListener('click', () => refreshActiveSubscription().catch(reportError));
        return btn;
      })(),
    ]),
  ]);
  detail.appendChild(head);
  updateSubSearchUi();

  const activeSource = sub.source || 'pixiv';
  const activeStatus = subState.sourceStatus ? subState.sourceStatus[activeSource] : null;
  if (activeStatus && activeStatus.available === false) {
    detail.appendChild(subBanner(`服务端尚未启用 ${sub.sourceName || activeSource} 订阅源，请检查服务端配置。`));
  }
  if (sub.lastError) {
    detail.appendChild(subBanner(`同步失败：${subErrorMessage({ code: sub.lastError.code, message: sub.lastError.message })}${sub.lastError.code ? `（${sub.lastError.code}）` : ''}`, { retry: () => refreshActiveSubscription().catch(reportError) }));
  }
  const w = subState.works;
  if (w.error) {
    detail.appendChild(subBanner(`加载作品失败：${subErrorMessage({ code: w.error.code, message: w.error.message })}`, { retry: () => loadSubWorks({ reset: true }).catch(reportError) }));
  }
  if (w.stale && !w.error) {
    detail.appendChild(subBanner('当前显示的是缓存的旧作品列表（上游暂时不可达或限流），可稍后点「刷新作品」。', { info: true }));
  }

  if (w.loading && w.items.length === 0) {
    detail.appendChild(el('div', { className: 'sub-loading', role: 'status', text: w.query ? `正在搜索“${w.query}”…` : '正在加载作品…' }));
    updateSubSearchUi();
    return;
  }
  if (w.items.length === 0) {
    if (w.query && !w.error) {
      const clearBtn = el('button', { type: 'button', className: 'btn', text: '清除搜索' });
      clearBtn.addEventListener('click', () => clearSubSearch({ focusInput: true }));
      detail.appendChild(el('div', { className: 'sub-empty-box sub-search-empty' }, [
        el('div', { text: `当前订阅没有匹配“${w.query}”的作品` }),
        el('div', { className: 'sub-head-sub', text: '可尝试其他关键词，或清除搜索查看全部作品。' }),
        clearBtn,
      ]));
      updateSubSearchUi();
      return;
    }
    const box = el('div', { className: 'sub-empty-box' }, [
      el('div', { text: sub.lastError ? '暂时无法读取该用户的作品' : '该用户暂无可显示的作品' }),
      el('div', { className: 'sub-head-sub', text: sub.lastError ? '请按上方提示重试，或检查服务端该来源的配置。' : '可能尚未同步，或该创作者没有公开的可用作品。' }),
    ]);
    detail.appendChild(box);
    updateSubSearchUi();
    return;
  }

  const grid = el('div', { className: 'sub-grid' });
  for (const work of w.items) grid.appendChild(renderSubCard(work));
  detail.appendChild(grid);

  const infoParts = [`已显示 ${w.items.length} / 共 ${w.total}`];
  if (subState.hideR18 && w.r18Count > 0) infoParts.push(`已隐藏 ${w.r18Count} 个 R-18 作品`);
  const footer = el('div', { className: 'sub-pager' }, [el('span', { className: 'sub-pager-info', text: infoParts.join(' · ') })]);
  if (w.hasMore) {
    const more = el('button', { type: 'button', id: 'btn-sub-load-more', className: 'btn', text: w.loading ? '加载中…' : '加载更多' });
    more.disabled = w.loading;
    more.addEventListener('click', () => loadSubWorks({ reset: false }).catch(reportError));
    footer.appendChild(more);
  }
  detail.appendChild(footer);
  updateSubSearchUi();
}

function archiveSizeText(n) {
  const num = Number(n) || 0;
  if (typeof formatSize === 'function') return formatSize(num);
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  if (num >= 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${num} B`;
}

/** R58：保存/修复任务阶段（phase）→ 中文标签 + 进度文本；保留旧 {done,total} 页数语义 */
function jobPhaseInfo(job, fallbackTotal) {
  const p = (job && job.progress) || {};
  const done = Number.isFinite(Number(p.done)) ? Number(p.done) : 0;
  const totalNum = Number(p.total);
  const total = Number.isFinite(totalNum) && totalNum > 0 ? totalNum : (Number(fallbackTotal) || 0);
  const progress = { ...p, done, total };
  if (p.phase === 'archive_download') {
    const db = Math.max(0, Number(p.doneBytes) || 0);
    const tb = Math.max(0, Number(p.totalBytes) || 0);
    const mb = (n) => `${(n / (1024 * 1024)).toFixed(2)} MB`;
    const label = tb > 0 ? `下载图包中 ${mb(db)} / ${mb(tb)}` : `下载图包中 ${mb(db)}`;
    return { kind: 'busy', label, disabled: true, progress, phase: p.phase, phaseText: label, error: null };
  }
  if (p.phase === 'archive_extract') {
    const label = '解压图包中…';
    const phaseText = total > 0 ? `解压图包中…（共 ${total} 页）` : '解压图包中…';
    return { kind: 'busy', label, disabled: true, progress, phase: p.phase, phaseText, error: null };
  }
  const archiveJob = p.archiveCount > 0 || p.archiveIndex > 0 || p.archiveImageCount > 0 || job?.repair === true || job?.result?.archiveIncluded === true;
  if (p.phase === 'finalizing' && archiveJob) {
    const label = total > 0 ? `写入图片 ${done}/${total}` : '整理图片中…';
    return { kind: 'busy', label, disabled: true, progress, phase: p.phase, phaseText: label, error: null };
  }
  const label = total > 0 ? `下载中 ${done}/${total}` : '保存中…';
  return { kind: 'busy', label, disabled: true, progress, phase: p.phase || 'pages', phaseText: total > 0 ? `进度 ${done}/${total}` : '', error: null };
}

function getWorkUiState(work) {
  const sid = work.sourceId;
  const job0 = subState.workJobs.get(sid) || null;
  if (subState.pending.get(sid) === 'posting') {
    return { kind: 'busy', label: work.saved && work.needsArchiveRepair ? '准备补全图包…' : '保存中…', disabled: true, progress: null, error: null, phaseText: '' };
  }
  // R58：已保存旧作品正在补全图包（job.repair=true 或服务端 DTO repairing=true）→ 优先显示图包进度，不直接显示已保存禁用态
  if (job0 && job0.repair === true && job0.status !== 'failed' && job0.status !== 'done') {
    return jobPhaseInfo(job0, work.pageCount);
  }
  if (work.repairing === true) {
    return jobPhaseInfo(job0 || { repair: true, progress: work.progress || { phase: 'pages' } }, work.pageCount);
  }
  if (work.saved || work.saveState === 'saved') {
    return { kind: 'saved', label: work.inLibrary === false ? '已保存 · 刷新库中' : '✓ 已喜欢 · 已落盘', disabled: true, progress: work.progress || null, error: null, phaseText: '' };
  }
  if (work.supported === false) {
    return { kind: 'unsupported', label: '不支持保存', disabled: true, progress: null, error: null, title: unsupportedReasonText(work), phaseText: '' };
  }
  let job = job0;
  if (!job && (work.saveState === 'queued' || work.saveState === 'downloading' || work.saveState === 'failed')) {
    job = {
      status: work.saveState === 'failed' ? 'failed' : work.saveState === 'queued' ? 'queued' : 'running',
      progress: work.progress || null,
      error: work.error || null,
    };
  }
  const likeErr = subState.likeErrors.get(sid);
  if (likeErr) return { kind: 'failed', label: '重试保存', disabled: false, progress: null, error: likeErr, phaseText: '' };
  if (job) {
    if (job.status === 'failed') {
      return { kind: 'failed', label: '重试保存', disabled: false, progress: job.progress || null, error: job.error || { code: 'download_failed', message: '保存失败' }, phaseText: '' };
    }
    return jobPhaseInfo(job, work.pageCount);
  }
  return { kind: 'idle', label: '喜欢该作品', disabled: false, progress: null, error: null, phaseText: '' };
}

/** 修复失败错误（保存态旧作品）或补全按钮可见性共用判定 */
function repairUiInfo(work) {
  const sid = work.sourceId;
  const job = subState.workJobs.get(sid) || null;
  const activeRepair = (job && job.repair === true && (job.status === 'queued' || job.status === 'running')) || work.repairing === true;
  const pending = subState.pending.get(sid) === 'posting';
  const error = work.repairError || (work.saved && work.needsArchiveRepair ? subState.likeErrors.get(sid) : null);
  const visible = work.saved === true && work.needsArchiveRepair === true && !activeRepair && !pending;
  return { visible, error: activeRepair ? null : error, activeRepair };
}

/** R59：已保存作品是否显示「取消喜欢并清除」（活动 repair/保存中禁用或隐藏；不干扰已保存主按钮） */
function unlikeUiInfo(work) {
  const sid = work.sourceId;
  const job = subState.workJobs.get(sid) || null;
  const activeRepair = (job && job.repair === true && (job.status === 'queued' || job.status === 'running')) || work.repairing === true;
  const busyBusy = subState.pending.get(sid) === 'posting' || subState.unlikeClear.busy === true;
  const visible = work.saved === true && !activeRepair && !busyBusy;
  return { visible, activeRepair };
}

function openUnlikeClearDialog(subId, work) {
  if (!subId || !work || work.saved !== true) return;
  if (subState.unlikeClear.busy) return;
  const dlg = $('dlg-unlike-clear'); if (!dlg) return;
  subState.unlikeClear.target = { subId, sourceId: work.sourceId, title: work.title || `作品 ${work.sourceId}` };
  if ($('unlike-clear-desc')) $('unlike-clear-desc').textContent = `将取消喜欢并清除「${work.title || `作品 ${work.sourceId}`}」已落盘的壁纸文件。`;
  const err = $('unlike-clear-error'); if (err) { err.hidden = true; err.textContent = ''; }
  const btn = $('btn-unlike-clear-confirm'); if (btn) { btn.disabled = false; btn.textContent = '取消喜欢并清除'; }
  if (!dlg.open) dlg.showModal();
}

function applyUnsavedToWork(work) {
  if (!work) return;
  work.saved = false;
  work.liked = false;
  work.inLibrary = false;
  work.saveState = 'not_saved';
  work.savedAt = null;
  work.savedWorkId = null;
  work.error = null;
  work.progress = null;
  work.needsArchiveRepair = false;
  work.repairing = false;
  work.repairError = null;
  work.archiveIncluded = false;
}

async function confirmUnlikeClear() {
  if (subState.unlikeClear.busy) return;
  const target = subState.unlikeClear.target;
  if (!target) return;
  const profile = state.profile;
  const btn = $('btn-unlike-clear-confirm'); const errBox = $('unlike-clear-error');
  subState.unlikeClear.busy = true;
  if (btn) { btn.disabled = true; btn.textContent = '清除中…'; }
  if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
  try {
    const res = await apiFetch(`/api/subscriptions/${encodeURIComponent(target.subId)}/works/${encodeURIComponent(target.sourceId)}/save`, { method: 'DELETE' });
    if (profile !== state.profile) return;
    const work = subState.works.items.find((w) => String(w.sourceId) === String(target.sourceId));
    const wasRepairKeep = res && res.action === 'canceled' && res.cleared === false;
    if (work) {
      if (wasRepairKeep) {
        work.repairing = false;
        work.repairError = null;
        // 旧保存仍在（saved 保持 true/needsArchiveRepair 由后端/旧 work.json 决定）
        if (work.archiveIncluded === true) work.needsArchiveRepair = false;
      } else {
        applyUnsavedToWork(work);
      }
      subState.workJobs.delete(target.sourceId);
      subState.likeErrors.delete(target.sourceId);
      subState.pending.delete(target.sourceId);
    }
    const dlg = $('dlg-unlike-clear'); if (dlg && dlg.open) dlg.close();
    subState.unlikeClear.target = null;
    if (work) updateSubCardState(work.sourceId);
    if (subState.preview.open && subState.preview.work && String(subState.preview.work.sourceId) === String(target.sourceId)) updateSubPreviewLike();
    if (!subState.works.loading) renderSubDetail();
    toast(wasRepairKeep ? '已取消补全图包，旧保存作品仍保留' : '已取消喜欢并清除', 'ok');
    if (typeof refreshLibraryPreservingView === 'function') { try { await refreshLibraryPreservingView(); } catch { /* 主库稍后轮询同步 */ } }
    if (typeof pollQueue === 'function') pollQueue().catch(() => {});
  } catch (err) {
    if (profile === state.profile) {
      const e = { code: err?.code || '', message: err?.message || '请稍后重试' };
      if (errBox) { errBox.hidden = false; errBox.textContent = `取消喜欢并清除失败：${e.message}`; }
      toast(`取消喜欢并清除失败：${e.message}`, 'error');
    }
  } finally {
    subState.unlikeClear.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '取消喜欢并清除'; }
  }
}

function updateSubCardState(sourceId) {
  const card = $('sub-detail')?.querySelector(`.sub-card[data-source-id="${sourceId}"]`);
  if (!card) return;
  const work = subState.works.items.find((w) => w.sourceId === sourceId);
  if (!work) return;
  const ui = getWorkUiState(work);
  const repairInfo = repairUiInfo(work);
  const btn = card.querySelector('.sub-like-btn');
  const errBox = card.querySelector('.sub-work-error');
  const prog = card.querySelector('.sub-work-progress');
  const repairBtn = card.querySelector('.sub-repair-btn');
  if (btn) {
    btn.textContent = ui.label;
    btn.disabled = ui.disabled;
    btn.classList.toggle('saved', ui.kind === 'saved');
    btn.classList.toggle('failed', ui.kind === 'failed');
    btn.title = ui.kind === 'unsupported' ? (ui.title || '暂不支持保存') : '';
    btn.setAttribute('aria-label', `${ui.label}${ui.title ? `（${ui.title}）` : ''}：${work.title}`);
  }
  if (repairBtn) {
    repairBtn.hidden = !repairInfo.visible;
    repairBtn.disabled = !repairInfo.visible || ui.kind === 'busy';
    repairBtn.textContent = '补全图包';
    repairBtn.setAttribute('aria-label', `补全图包：${work.title || work.sourceId}`);
    repairBtn.title = '重新下载该帖的 zip/cbz 图包并补全图片页（旧作品保留到新目录完整后替换）';
  }
  const shownError = ui.error || repairInfo.error;
  if (errBox) {
    if (shownError) {
      errBox.hidden = false;
      errBox.textContent = subErrorMessage(shownError);
      errBox.title = errBox.textContent;
    } else {
      errBox.hidden = true;
      errBox.textContent = '';
    }
  }
  if (prog) {
    if (ui.kind === 'busy' && ui.phaseText) {
      prog.hidden = false;
      prog.textContent = ui.phaseText;
    } else if (ui.kind === 'busy' && ui.progress && ui.progress.total > 0) {
      prog.hidden = false;
      prog.textContent = `进度 ${ui.progress.done}/${ui.progress.total}`;
    } else {
      prog.hidden = true;
      prog.textContent = '';
    }
  }
  const unlikeBtn = card.querySelector('.sub-unlike-btn');
  if (unlikeBtn) {
    const u = unlikeUiInfo(work);
    unlikeBtn.hidden = !(u.visible && ui.kind === 'saved');
    unlikeBtn.disabled = !u.visible || subState.unlikeClear.busy;
    unlikeBtn.textContent = '取消喜欢并清除';
    unlikeBtn.setAttribute('aria-label', `取消喜欢并清除：${work.title || work.sourceId}`);
    unlikeBtn.title = '删除该作品已落盘的文件（不可恢复），订阅恢复未喜欢；之后可重新下载';
  }
  const savedBadge = card.querySelector('.sub-thumb-saved');
  if (savedBadge) savedBadge.hidden = !(work.saved || work.saveState === 'saved');
  updateSubPreviewLike();
}

function previewPageUrl(subId, work, idx) {
  const url = `/previews/${encodeURIComponent(subId)}/${encodeURIComponent(work.sourceId)}/${idx}`;
  return appendQueryParams(url, { includeR18: work.isR18 === true ? '1' : undefined, profile: state.profile, token: state.token });
}

function subPreviewPageCount(work) {
  return Math.max(0, Number(work?.pageCount) || 0);
}

function updateSubPreviewLike() {
  const p = subState.preview;
  const btn = $('btn-sub-work-like');
  if (!p || !p.open || !p.work || !btn) return;
  const work = p.work;
  const ui = getWorkUiState(work);
  const repairInfo = repairUiInfo(work);
  btn.textContent = ui.label;
  btn.disabled = ui.disabled;
  btn.classList.toggle('saved', ui.kind === 'saved');
  btn.classList.toggle('failed', ui.kind === 'failed');
  btn.title = ui.kind === 'unsupported' ? (ui.title || '暂不支持保存') : '';
  btn.setAttribute('aria-label', `${ui.label}${ui.title ? `（${ui.title}）` : ''}：${work.title || work.sourceId}`);
  const repairBtn = $('btn-sub-work-repair');
  if (repairBtn) {
    repairBtn.hidden = !repairInfo.visible;
    repairBtn.disabled = !repairInfo.visible || ui.kind === 'busy';
    repairBtn.textContent = '补全图包';
    repairBtn.setAttribute('aria-label', `补全图包：${work.title || work.sourceId}`);
    repairBtn.title = '重新下载该帖的 zip/cbz 图包并补全图片页（旧作品保留到新目录完整后替换）';
  }
  const unlikeBtn = $('btn-sub-work-unlike');
  if (unlikeBtn) {
    const u = unlikeUiInfo(work);
    unlikeBtn.hidden = !(u.visible && ui.kind === 'saved');
    unlikeBtn.disabled = !u.visible || subState.unlikeClear.busy;
    unlikeBtn.setAttribute('aria-label', `取消喜欢并清除：${work.title || work.sourceId}`);
  }
  const errBox = $('sub-work-like-error');
  const shownError = ui.error || repairInfo.error;
  if (errBox) {
    if (shownError) {
      errBox.hidden = false;
      errBox.textContent = subErrorMessage(shownError);
      errBox.title = errBox.textContent;
    } else {
      errBox.hidden = true;
      errBox.textContent = '';
    }
  }
  const prog = $('sub-work-like-progress');
  if (prog) {
    if (ui.kind === 'busy' && ui.phaseText) {
      prog.hidden = false;
      prog.textContent = ui.phaseText;
    } else if (ui.kind === 'busy' && ui.progress && ui.progress.total > 0) {
      prog.hidden = false;
      prog.textContent = `保存进度 ${ui.progress.done}/${ui.progress.total}`;
    } else {
      prog.hidden = true;
      prog.textContent = '';
    }
  }
  const savedBadge = $('sub-work-saved-badge');
  if (savedBadge) savedBadge.hidden = !(work.saved || work.saveState === 'saved');
}

function updateSubWorkModalMeta() {
  const p = subState.preview;
  const work = p.work;
  if (!work) return;
  const total = subPreviewPageCount(work);
  const title = work.title || `作品 ${work.sourceId}`;
  if ($('sub-work-title')) $('sub-work-title').textContent = title;
  const meta = $('sub-work-meta');
  if (meta) {
    meta.textContent = '';
    meta.appendChild(subSourceBadge(work.source, work.serviceName, work.service, 'small'));
    meta.appendChild(el('span', { text: work.author || '未知作者' }));
    meta.appendChild(el('span', { text: total > 0 ? `${total} 页` : (work.hasArchives ? '含图包' : '0 页') }));
    if (work.hasArchives === true) {
      const archiveNames = Array.isArray(work.archiveNames) ? work.archiveNames.filter((x) => typeof x === 'string' && x) : [];
      const archiveTitle = `含图包${archiveNames.length ? `：${archiveNames.join('、')}` : ''}（保存/补全时提取 zip/cbz 内图片并与直出图去重）`;
      meta.appendChild(el('span', { className: 'sub-work-archive-badge', text: Number(work.archiveCount) > 1 ? `含图包 ×${work.archiveCount}` : '含图包', title: archiveTitle, 'aria-label': archiveTitle }));
    }
    if (work.isR18 === true) meta.appendChild(el('span', { className: 'sub-work-r18', text: 'R-18' }));
  }
  const tagsBox = $('sub-work-tags');
  if (tagsBox) {
    tagsBox.textContent = '';
    const tags = Array.isArray(work.tags) ? work.tags.filter((x) => typeof x === 'string' && x.trim()) : [];
    if (tags.length > 0) {
      for (const tag of tags.slice(0, 16)) tagsBox.appendChild(el('span', { className: 'sub-work-tag', text: `#${tag}` }));
      if (tags.length > 16) tagsBox.appendChild(el('span', { className: 'sub-work-no-tags', text: `+${tags.length - 16}` }));
    } else {
      tagsBox.appendChild(el('span', { className: 'sub-work-no-tags', text: '无标签' }));
    }
  }
  const line = $('sub-work-source-line');
  if (line) {
    line.textContent = '';
    line.appendChild(el('span', { text: `来源：${subSourceBadgeText(work.source, work.serviceName, work.service)}` }));
    if (work.author) line.appendChild(el('span', { text: `作者：${work.author}` }));
    if (work.sourceUrl) line.appendChild(el('a', { href: work.sourceUrl, target: '_blank', rel: 'noopener noreferrer', text: '原作品页 ↗' }));
  }
  const img = $('sub-work-image');
  if (img) img.alt = work.isR18 === true ? `R-18 原图页：${title}` : title;
}

function updateSubWorkModalPage() {
  const p = subState.preview;
  const work = p.work;
  if (!work) return;
  const total = subPreviewPageCount(work);
  const idx = Math.min(Math.max(p.index, 0), Math.max(0, total - 1));
  const indicator = $('sub-work-page-indicator');
  if (indicator) indicator.textContent = total > 0 ? `${idx + 1} / ${total}` : '0 / 0';
  const prev = $('btn-sub-work-prev');
  const next = $('btn-sub-work-next');
  if (prev) prev.disabled = idx <= 0;
  if (next) next.disabled = idx >= total - 1;
  const loading = $('sub-work-loading');
  const errBox = $('sub-work-error');
  const errText = $('sub-work-error-text');
  const img = $('sub-work-image');
  if (errBox) errBox.hidden = !p.error;
  if (errText) errText.textContent = p.error ? subErrorMessage(p.error) : '';
  if (loading) loading.hidden = !p.loading;
  if (img && p.error) img.hidden = true;
  const stage = $('sub-work-stage');
  if (stage) stage.setAttribute('aria-busy', p.loading ? 'true' : 'false');
  // 大图背景：先用 /thumbs 低清同图模糊铺底（不直接请求上游；R-18 仅揭示后才有 thumbUrl），再显示 /previews 原图页
  const blur = $('sub-work-blur');
  if (blur) {
    if (work.thumbUrl) {
      const bg = proxySubUrl(work.thumbUrl);
      blur.style.backgroundImage = `url("${bg.replace(/"/g, '%22')}")`;
    } else {
      blur.style.backgroundImage = '';
    }
  }
}

function loadSubWorkPage(index, { retry = false } = {}) {
  const p = subState.preview;
  if (!p.open || !p.work) return;
  const total = subPreviewPageCount(p.work);
  if (!Number.isInteger(index) || index < 0 || index >= total) return;
  p.index = index;
  p.error = null;
  p.loading = true;
  const seq = ++p.loadSeq;
  const profile = state.profile;
  const work = p.work;
  const subId = p.subId;
  const img = $('sub-work-image');
  if (!img) return;
  updateSubWorkModalPage();
  img.onload = null;
  img.onerror = null;
  img.classList.remove('loaded');
  img.hidden = true;
  let url = previewPageUrl(subId, work, index);
  if (retry) url = appendQueryParams(url, { _retry: String(Date.now()) });
  img.onload = () => {
    if (!p.open || p.loadSeq !== seq || state.profile !== profile) return;
    p.loading = false;
    p.error = null;
    img.hidden = false;
    img.classList.add('loaded');
    updateSubWorkModalPage();
  };
  img.onerror = () => {
    if (!p.open || p.loadSeq !== seq || state.profile !== profile) return;
    p.loading = false;
    p.error = { code: 'preview_load_failed', message: '原图页加载失败，请检查网络/代理或稍后重试' };
    updateSubWorkModalPage();
  };
  img.src = url;
}

function openSubWorkModal(work, opener) {
  if (!work || work.supported === false || subPreviewPageCount(work) <= 0) return;
  // R-18 未在列表揭示时禁止打开/请求 preview；揭示仅通过列表「显示封面」按钮发生
  if (work.isR18 === true && !subState.reveal.has(work.sourceId)) return;
  const dlg = $('dlg-sub-work');
  if (!dlg || !subState.activeId) return;
  if (subState.preview.open && dlg.open) return;
  subState.preview = {
    open: true,
    subId: subState.activeId,
    work,
    index: 0,
    loadSeq: 0,
    opener: opener || document.activeElement || null,
    loading: false,
    error: null,
  };
  updateSubWorkModalMeta();
  updateSubWorkModalPage();
  updateSubPreviewLike();
  if (!dlg.open) dlg.showModal();
  const closeBtn = $('btn-sub-work-close');
  if (closeBtn) closeBtn.focus({ preventScroll: true });
  const img = $('sub-work-image');
  if (img) { img.hidden = true; img.removeAttribute('src'); img.classList.remove('loaded'); }
  loadSubWorkPage(0);
}

function closeSubWorkModal({ restoreFocus = true } = {}) {
  const p = subState.preview;
  if (!p) return;
  const opener = p.opener;
  const wasOpen = p.open;
  p.open = false;
  p.loadSeq += 1;
  const img = $('sub-work-image');
  if (img) {
    img.onload = null;
    img.onerror = null;
    img.classList.remove('loaded');
    img.removeAttribute('src');
    img.hidden = true;
  }
  const loading = $('sub-work-loading');
  if (loading) loading.hidden = true;
  const errBox = $('sub-work-error');
  if (errBox) errBox.hidden = true;
  const blur = $('sub-work-blur');
  if (blur) blur.style.backgroundImage = '';
  const dlg = $('dlg-sub-work');
  if (dlg && dlg.open) dlg.close();
  subState.preview = { open: false, subId: null, work: null, index: 0, loadSeq: p.loadSeq, opener: null, loading: false, error: null };
  if (restoreFocus && wasOpen && opener && opener.isConnected && typeof opener.focus === 'function') {
    try { opener.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

function subWorkGo(delta) {
  const p = subState.preview;
  if (!p.open || !p.work) return;
  const next = p.index + delta;
  const total = subPreviewPageCount(p.work);
  if (next < 0 || next >= total) return;
  loadSubWorkPage(next);
}

function bindSubWorkModalEvents() {
  const dlg = $('dlg-sub-work');
  if (!dlg || dlg.dataset.bound === '1') return;
  dlg.dataset.bound = '1';
  dlg.addEventListener('click', (event) => {
    if (event.target === dlg) closeSubWorkModal();
  });
  dlg.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeSubWorkModal();
  });
  dlg.addEventListener('keydown', (event) => {
    if (!dlg.open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSubWorkModal();
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      subWorkGo(-1);
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      subWorkGo(1);
      return;
    }
    if (event.key === 'Tab') {
      const list = [...dlg.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((node) => !node.disabled && !node.hidden && node.getClientRects().length > 0);
      if (list.length === 0) { event.preventDefault(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !dlg.contains(active)) { event.preventDefault(); last.focus(); }
      } else if (active === last || !dlg.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  });
  const closeBtn = $('btn-sub-work-close');
  if (closeBtn) closeBtn.addEventListener('click', () => closeSubWorkModal());
  const prev = $('btn-sub-work-prev');
  if (prev) prev.addEventListener('click', () => subWorkGo(-1));
  const next = $('btn-sub-work-next');
  if (next) next.addEventListener('click', () => subWorkGo(1));
  const retry = $('btn-sub-work-retry');
  if (retry) retry.addEventListener('click', () => {
    const p = subState.preview;
    if (p.open && p.work) loadSubWorkPage(p.index, { retry: true });
  });
  const likeBtn = $('btn-sub-work-like');
  if (likeBtn) likeBtn.addEventListener('click', () => {
    const p = subState.preview;
    if (p.open && p.work) likeWork(p.subId, p.work).catch(reportError);
  });
  const repairBtn = $('btn-sub-work-repair');
  if (repairBtn) repairBtn.addEventListener('click', () => {
    const p = subState.preview;
    if (p.open && p.work) repairWork(p.subId, p.work).catch(reportError);
  });
  const unlikeBtn = $('btn-sub-work-unlike');
  if (unlikeBtn) unlikeBtn.addEventListener('click', () => {
    const p = subState.preview;
    if (p.open && p.work) openUnlikeClearDialog(p.subId, p.work);
  });
}

function renderSubCard(work) {
  const r18 = work.isR18 === true;
  const revealed = !r18 || subState.reveal.has(work.sourceId);
  const card = el('article', { className: 'sub-card', dataset: { sourceId: work.sourceId } });
  const unsupported = work.supported === false;
  const thumb = el('div', { className: `sub-thumb${!unsupported && !revealed ? ' locked' : ''}` });
  if (unsupported) {
    // 不支持保存的作品（纯视频/非图片附件/空帖/超页数）：中性占位，不请求缩略图/不显示 R-18 揭示按钮
    const ph = el('div', { className: 'sub-thumb-placeholder' }, [
      el('span', { text: '暂不支持此作品类型' }),
      el('span', { className: 'unsupported-reason', text: unsupportedReasonText(work) }),
    ]);
    thumb.appendChild(ph);
    if (r18) thumb.appendChild(el('span', { className: 'sub-thumb-badge r18', text: 'R-18' }));
  } else if (revealed && work.thumbUrl) {
    // 封面：同图模糊背景铺满（object-fit cover）+ 前景 contain 完整显示（竖图不硬裁、不空洞）；先显示骨架，加载失败保留占位。
    const thumbSrc = proxySubUrl(work.thumbUrl);
    const blur = el('div', { className: 'sub-thumb-blur', 'aria-hidden': 'true' });
    blur.style.backgroundImage = `url("${thumbSrc.replace(/"/g, '%22')}")`;
    thumb.appendChild(blur);
    const img = el('img', { className: 'sub-thumb-fg', alt: r18 ? 'R-18 内容' : (work.title || ''), loading: 'lazy', decoding: 'async' });
    const skeleton = el('div', { className: 'sub-thumb-skeleton', 'aria-hidden': 'true' });
    img.addEventListener('load', () => { skeleton.hidden = true; img.classList.add('loaded'); }, { once: true });
    img.addEventListener('error', () => {
      skeleton.hidden = true;
      img.replaceWith(el('div', { className: 'sub-loading', text: '缩略图加载失败' }));
    }, { once: true });
    thumb.appendChild(img);
    thumb.appendChild(skeleton);
    img.src = thumbSrc;
  } else if (r18 && !revealed) {
    thumb.appendChild(el('div', { className: 'sub-thumb-badge r18', text: 'R-18' }));
    thumb.appendChild(el('span', { text: 'R-18 内容 · 封面未加载' }));
    const revealBtn = el('button', { type: 'button', className: 'btn', text: '显示封面', 'aria-label': `显示 R-18 封面：${work.title || work.sourceId}` });
    revealBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      subState.reveal.add(work.sourceId);
      renderSubDetail();
    });
    thumb.appendChild(revealBtn);
  } else if (work.hasArchives) {
    // R58：仅图包（无直出图）的封面占位——保存/补全后从图包提取图片；不误导为固定页数
    thumb.appendChild(el('div', { className: 'sub-thumb-archive-placeholder' }, [
      el('span', { className: 'sub-thumb-archive-icon', text: '图包' }),
      el('span', { className: 'sub-thumb-archive-title', text: work.archiveCount > 1 ? `含 ${work.archiveCount} 个图包` : '含图包' }),
      el('span', { className: 'unsupported-reason', text: work.archiveIncluded ? '已提取图包内图片' : '保存后提取图包内图片' }),
    ]));
  } else {
    thumb.appendChild(el('div', { className: 'sub-loading', text: '暂无封面' }));
  }
  if (!unsupported) {
    if (revealed) {
      if (r18) thumb.appendChild(el('span', { className: 'sub-thumb-badge r18', text: 'R-18' }));
      else thumb.appendChild(el('span', { className: 'sub-thumb-badge', text: work.workType === 'manga' ? '漫画' : work.source === 'kemono' ? 'Kemono' : '插画' }));
    }
    if (Number(work.pageCount) > 0) thumb.appendChild(el('span', { className: 'sub-thumb-pages', text: `×${work.pageCount}`, title: `共 ${work.pageCount} 页` }));
    if (work.hasArchives === true) {
      const archiveNames = Array.isArray(work.archiveNames) ? work.archiveNames.filter((x) => typeof x === 'string' && x) : [];
      const archiveTitle = `含图包${archiveNames.length ? `：${archiveNames.join('、')}` : ''}（保存时自动解压提取 zip/cbz 内图片，与直出图去重）`;
      thumb.appendChild(el('span', { className: 'sub-thumb-archive', text: Number(work.archiveCount) > 1 ? `含图包 ×${work.archiveCount}` : '含图包', title: archiveTitle, 'aria-label': archiveTitle }));
    }
  }
  const savedBadge = el('span', { className: 'sub-thumb-saved', text: '已保存' });
  savedBadge.hidden = !(work.saved || work.saveState === 'saved');
  thumb.appendChild(savedBadge);
  card.appendChild(thumb);

  const metaBits = [];
  if (work.author) metaBits.push(work.author);
  if (Number(work.pageCount) > 0) metaBits.push(`${work.pageCount} 页`);
  else if (work.hasArchives) metaBits.push('含图包');
  const meta = el('div', { className: 'sub-card-meta' }, [subSourceBadge(work.source, work.serviceName, work.service, 'small'), el('span', { text: metaBits.join(' · ') })]);
  if (work.sourceUrl) {
    const link = el('a', { href: work.sourceUrl, target: '_blank', rel: 'noopener noreferrer', text: '原作品页' });
    meta.appendChild(link);
  }
  const body = el('div', { className: 'sub-card-body' }, [
    el('div', { className: 'sub-card-title', text: work.title || `作品 ${work.sourceId}`, title: work.title || '' }),
    meta,
  ]);
  if (Array.isArray(work.tags) && work.tags.length > 0) {
    body.appendChild(el('div', { className: 'sub-card-tags', text: work.tags.slice(0, 5).map((t) => `#${t}`).join(' '), title: work.tags.join(' / ') }));
  }
  const btn = el('button', { type: 'button', className: 'btn btn-primary sub-like-btn', 'aria-label': `喜欢该作品：${work.title || work.sourceId}` });
  btn.addEventListener('click', () => { likeWork(subState.activeId, work).catch(reportError); });
  const errBox = el('div', { className: 'sub-work-error', hidden: 'hidden' });
  const prog = el('div', { className: 'sub-work-progress', hidden: 'hidden' });
  const repairBtn = el('button', { type: 'button', className: 'btn sub-repair-btn', text: '补全图包', 'aria-label': `补全图包：${work.title || work.sourceId}`, hidden: 'hidden' });
  repairBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    repairWork(subState.activeId, work).catch(reportError);
  });
  const unlikeBtn = el('button', { type: 'button', id: `UnlikeClearButton_${work.sourceId}`, className: 'btn btn-danger-soft sub-unlike-btn', text: '取消喜欢并清除', 'aria-label': `取消喜欢并清除：${work.title || work.sourceId}`, hidden: 'hidden' });
  unlikeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    openUnlikeClearDialog(subState.activeId, work);
  });
  body.appendChild(el('div', { className: 'sub-card-foot' }, [prog, errBox, unlikeBtn, repairBtn, btn]));
  card.appendChild(body);
  // 可保存且有图片页的作品：点卡片/封面打开详情灯箱（按钮、链接、R-18 揭示按钮不触发）；R-18 未揭示不能打开/不能请求 preview
  const openable = !unsupported && (!r18 || revealed) && Number(work.pageCount) > 0 && Boolean(work.thumbUrl);
  if (openable) {
    thumb.classList.add('clickable');
    thumb.tabIndex = 0;
    thumb.setAttribute('role', 'button');
    thumb.setAttribute('aria-label', `查看作品详情：${work.title || work.sourceId}`);
    thumb.title = '点击查看原图与作品详情';
    thumb.addEventListener('keydown', (event) => {
      if (event.target !== thumb) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openSubWorkModal(work, thumb);
      }
    });
    card.addEventListener('click', (event) => {
      if (event.target.closest('button, a, input, select, textarea')) return;
      openSubWorkModal(work, thumb);
    });
  }
  // 初态由 updateSubCardState 统一驱动（需在 DOM 挂载后查询；这里先塞入临时父节点不必要，直接按状态设置）
  const ui = getWorkUiState(work);
  btn.textContent = ui.label;
  btn.disabled = ui.disabled;
  btn.classList.toggle('saved', ui.kind === 'saved');
  btn.classList.toggle('failed', ui.kind === 'failed');
  btn.title = ui.kind === 'unsupported' ? (ui.title || '暂不支持保存') : '';
  btn.setAttribute('aria-label', `${ui.label}${ui.title ? `（${ui.title}）` : ''}：${work.title || work.sourceId}`);
  if (ui.error) {
    errBox.hidden = false;
    errBox.textContent = subErrorMessage(ui.error);
    errBox.title = errBox.textContent;
  }
  if (ui.kind === 'busy' && ui.phaseText) {
    prog.hidden = false;
    prog.textContent = ui.phaseText;
  } else if (ui.kind === 'busy' && ui.progress && ui.progress.total > 0) {
    prog.hidden = false;
    prog.textContent = `进度 ${ui.progress.done}/${ui.progress.total}`;
  }
  if (unlikeUiInfo(work).visible && ui.kind === 'saved') unlikeBtn.hidden = false;
  if (work.saved && work.needsArchiveRepair && !work.repairing && ui.kind === 'saved') {
    repairBtn.hidden = false;
    repairBtn.disabled = false;
    const repairErr = work.repairError || subState.likeErrors.get(work.sourceId);
    if (repairErr && !ui.error) {
      errBox.hidden = false;
      errBox.textContent = subErrorMessage(repairErr);
      errBox.title = errBox.textContent;
    }
  }
  return card;
}

function markWorkSaved(sourceId, result) {
  const work = subState.works.items.find((w) => w.sourceId === sourceId);
  if (!work) return;
  // R58：图包补齐/新保存含图包完成后更新页数/图包标记（旧作品保留 saved=true；needsArchiveRepair→false）
  if (result && result.archiveIncluded === true) {
    work.archiveIncluded = true;
    work.archivesIncluded = Array.isArray(result.archivesIncluded) ? result.archivesIncluded : [];
    work.archiveCount = Number(result.archiveCount) || work.archivesIncluded.length || work.archiveCount || 0;
    work.hasArchives = true;
    work.needsArchiveRepair = false;
    work.repairing = false;
    work.repairError = null;
    work.supported = true;
    work.unsupportedReason = null;
    if (Number(result.pageCount) > 0) work.pageCount = Number(result.pageCount);
  }
  if (result && result.repaired === true) work.repaired = true;
  work.repairing = false;
  work.repairError = null;
  const pageCount = Number(work.pageCount) || 0;
  work.saved = true;
  work.liked = true;
  work.saveState = 'saved';
  work.inLibrary = result?.inLibrary !== false;
  work.progress = result?.progress || (pageCount > 0 ? { done: pageCount, total: pageCount } : work.progress || null);
  work.error = null;
  work.savedAt = work.savedAt || new Date().toISOString();
  work.workId = result?.workId || work.workId || `${work.source || 'pixiv'}:${sourceId}`;
  subState.workJobs.delete(sourceId);
  subState.likeErrors.delete(sourceId);
}

function savedWorkInfo(subId, sourceId, result, profile) {
  const work = subState.works.items.find((w) => w.sourceId === sourceId);
  return {
    workId: result?.workId || work?.workId || '',
    title: work?.title || subState.workTitles.get(sourceId) || `作品 ${sourceId}`,
    sourceId,
    subscriptionId: subId,
    profileId: profile || state.profile,
    repaired: result?.repaired === true,
  };
}

function refreshLibraryAfterSave(info) {
  // R56：不切换视图、不自动播放/不自动关灯箱。
  // 全局提示条聚合本次/连续保存；壁纸库刷新交给 app.js 的合并管理器（串行 wallpapers→health、失败保留旧数据+自动重试+dirty 补刷）。
  if (info && typeof notifyLibrarySaved === 'function') notifyLibrarySaved(info);
  if (typeof requestLibraryRefresh === 'function') {
    requestLibraryRefresh().catch((err) => { if (typeof reportError === 'function') reportError(err); });
    return;
  }
  // 兼容旧 app.js（无管理器时）仍刷新且不静默吞错
  Promise.all([typeof loadWallpapers === 'function' ? loadWallpapers() : Promise.resolve(), typeof loadHealth === 'function' ? loadHealth() : Promise.resolve()])
    .catch((err) => { if (typeof reportError === 'function') reportError(err); });
}

async function likeWork(subId, work) {
  const sourceId = work.sourceId;
  if (!subId) return;
  if (subState.pending.get(sourceId) === 'posting') return;
  const profile = state.profile;
  subState.workTitles.set(sourceId, work.title || `作品 ${sourceId}`);
  subState.likeErrors.delete(sourceId);
  subState.pending.set(sourceId, 'posting');
  updateSubCardState(sourceId);
  try {
    const res = await apiFetch(`/api/subscriptions/${encodeURIComponent(subId)}/works/${encodeURIComponent(sourceId)}/like`, {
      method: 'POST',
      body: { allowR18: work.isR18 === true },
    });
    if (profile !== state.profile) return;
    subState.pending.delete(sourceId);
    if (res && res.saved) {
      markWorkSaved(sourceId, res);
      updateSubCardState(sourceId);
      refreshLibraryAfterSave(savedWorkInfo(subId, sourceId, res, profile));
      // 刷新列表中的已保存状态（以及 inLibrary）
      const idx = subState.items.findIndex((s) => s.id === subId);
      if (idx >= 0) renderSubList();
      return;
    }
    if (res && res.job) {
      subState.workJobs.set(sourceId, res.job);
      updateSubCardState(sourceId);
      startSaveJobPolling(subId, res.jobId || res.job.id, sourceId, profile);
      return;
    }
    // 未知响应：按刷新处理
    updateSubCardState(sourceId);
  } catch (err) {
    if (profile !== state.profile) return;
    subState.pending.delete(sourceId);
    const e = { code: err.code || '', message: err.message || '保存失败' };
    subState.likeErrors.set(sourceId, e);
    updateSubCardState(sourceId);
    if (err.code === 'auth_required' || err.code === 'cloudflare_blocked') toast('受限内容/来源站点需要凭证或访问策略允许：请在 NAS 服务端检查对应来源 Cookie（PIXIV_COOKIE / KEMONO_COOKIE）。', 'error');
    else if (err.code === 'no_library_root') toast('当前 Profile 没有配置壁纸库（roots），请先在「设置」里添加壁纸库。', 'error');
    else toast(`保存失败：${subErrorMessage(e)}`, 'error');
  }
}

/** R58：用户手动触发已保存旧作品补齐图包（POST like ?force=1，异步 job；不自动批量、不自动 like 新作品/不关灯箱/不播放） */
async function repairWork(subId, work) {
  const sourceId = work?.sourceId;
  if (!subId || !sourceId) return;
  if (subState.pending.get(sourceId) === 'posting') return;
  const existingJob = subState.workJobs.get(sourceId);
  if (existingJob && existingJob.repair === true && (existingJob.status === 'queued' || existingJob.status === 'running')) return;
  const profile = state.profile;
  subState.workTitles.set(sourceId, work.title || `作品 ${sourceId}`);
  subState.likeErrors.delete(sourceId);
  work.repairError = null;
  work.repairing = true;
  subState.pending.set(sourceId, 'posting');
  updateSubCardState(sourceId);
  try {
    const res = await apiFetch(`/api/subscriptions/${encodeURIComponent(subId)}/works/${encodeURIComponent(sourceId)}/like?force=1`, {
      method: 'POST',
      body: { force: true, allowR18: work.isR18 === true },
    });
    if (profile !== state.profile) return;
    subState.pending.delete(sourceId);
    if (res && res.saved) {
      work.repairing = false;
      if (res.archiveIncluded === true) {
        work.archiveIncluded = true;
        work.needsArchiveRepair = false;
        work.archivesIncluded = Array.isArray(res.archivesIncluded) ? res.archivesIncluded : work.archivesIncluded || [];
        if (Number(res.pageCount) > 0) work.pageCount = Number(res.pageCount);
        work.saved = true;
        work.saveState = 'saved';
      } else if (res.needsArchiveRepair !== true) {
        work.needsArchiveRepair = false;
      }
      updateSubCardState(sourceId);
      if (res.needsArchiveRepair !== true) toast(res.archiveIncluded ? '图包已完整，无需补全' : '该作品没有可补全的图包', 'ok');
      return;
    }
    if (res && res.job) {
      const job = { ...res.job, repair: true };
      subState.workJobs.set(sourceId, job);
      work.repairing = true;
      work.repairError = null;
      if (Number.isFinite(Number(job.progress?.total)) && Number(job.progress.total) > 0 && Number(work.pageCount) === 0) work.pageCount = Number(job.progress.total);
      updateSubCardState(sourceId);
      startSaveJobPolling(subId, res.jobId || res.job.id, sourceId, profile);
      return;
    }
    work.repairing = false;
    updateSubCardState(sourceId);
  } catch (err) {
    if (profile !== state.profile) return;
    subState.pending.delete(sourceId);
    work.repairing = false;
    const e = { code: err.code || '', message: err.message || '补全图包失败' };
    work.repairError = e;
    subState.likeErrors.set(sourceId, e);
    updateSubCardState(sourceId);
    toast(`补全图包失败：${subErrorMessage(e)}`, 'error');
  }
}

function startSaveJobPolling(subId, jobId, sourceId, profile) {
  if (!jobId) return;
  const oldTimer = subState.jobTimers.get(jobId);
  if (oldTimer) clearTimeout(oldTimer);
  const tick = async () => {
    subState.jobTimers.delete(jobId);
    if (profile !== state.profile) return;
    let job;
    try {
      job = await apiFetch(`/api/works-save-jobs/${encodeURIComponent(jobId)}`);
    } catch (err) {
      if (profile !== state.profile) return;
      if (err.status === 404) {
        subState.workJobs.delete(sourceId);
        const lostErr = { code: 'job_lost', message: '保存任务记录已丢失（服务可能已重启），请重试保存' };
        const w = subState.works.items.find((x) => x.sourceId === sourceId);
        if (w && w.saved) { w.repairing = false; w.repairError = lostErr; }
        subState.likeErrors.set(sourceId, lostErr);
        updateSubCardState(sourceId);
        return;
      }
      // 网络抖动：继续短暂轮询
      const timer = setTimeout(tick, 1500);
      subState.jobTimers.set(jobId, timer);
      return;
    }
    if (profile !== state.profile) return;
    if (!job || job.status === 'queued' || job.status === 'running') {
      if (job) {
        subState.workJobs.set(sourceId, job);
        const w = subState.works.items.find((x) => x.sourceId === sourceId);
        if (w && job.repair === true) w.repairing = true;
        updateSubCardState(sourceId);
      }
      const timer = setTimeout(tick, 800);
      subState.jobTimers.set(jobId, timer);
      return;
    }
    if (job.status === 'done') {
      const result = job.result || { saved: true, inLibrary: true, workId: job.workId, progress: job.progress };
      const wasRepair = job.repair === true || result.repaired === true;
      const work = subState.works.items.find((w) => w.sourceId === sourceId);
      markWorkSaved(sourceId, result);
      // R58：图包补齐/新保存含图包完成 → 更新卡片页数/图包徽标（重新渲染订阅列表中的卡片，保持灯箱打开并刷新其元信息）
      if (result.archiveIncluded === true || wasRepair) {
        if (!subState.works.loading) renderSubDetail();
        if (subState.preview.open && subState.preview.work && subState.preview.work.sourceId === sourceId) {
          updateSubWorkModalMeta();
          updateSubWorkModalPage();
        }
      } else {
        updateSubCardState(sourceId);
      }
      updateSubPreviewLike();
      // R56：全局保存提示条 + 可靠壁纸库刷新（即使当前在订阅视图/灯箱仍开着也更新主库数据）；R58 修复成功用「已补全图包」
      refreshLibraryAfterSave(savedWorkInfo(subId, sourceId, result, profile));
      if (wasRepair && result.repaired === true) toast(`图包已补全：${work?.title || subState.workTitles.get(sourceId) || sourceId}（共 ${result.pageCount || work?.pageCount || '?'} 页）`, 'ok');
      return;
    }
    if (job.status === 'failed') {
      const work = subState.works.items.find((w) => w.sourceId === sourceId);
      const e = job.error || { code: 'download_failed', message: '保存失败' };
      if (job.repair === true || (work && work.saved === true && work.repairing === true)) {
        // R58：修复失败保留旧已保存作品（不把 saved 置 false）；展示本地化错误并恢复「补全图包」按钮
        subState.workJobs.delete(sourceId);
        subState.likeErrors.set(sourceId, e);
        if (work) {
          work.repairing = false;
          work.repairError = e;
          work.saved = true;
          work.saveState = 'saved';
          work.inLibrary = true;
          work.progress = Number(work.pageCount) > 0 ? { done: Number(work.pageCount), total: Number(work.pageCount) } : work.progress || null;
        }
        updateSubCardState(sourceId);
        toast(`补全图包失败：${subErrorMessage(e)}`, 'error');
        return;
      }
      subState.workJobs.set(sourceId, job);
      if (work) {
        work.saveState = 'failed';
        work.saved = false;
        work.inLibrary = false;
        work.error = e;
        work.progress = job.progress || null;
      }
      updateSubCardState(sourceId);
      toast(`保存失败：${subErrorMessage(e)}`, 'error');
      return;
    }
    updateSubCardState(sourceId);
  };
  const timer = setTimeout(tick, 350);
  subState.jobTimers.set(jobId, timer);
}

async function detectSubscriptionInput() {
  const raw = $('sub-target').value.trim();
  const box = $('sub-detected');
  const seq = ++subState.parseSeq;
  if (!raw) {
    subState.detected = null;
    box.hidden = true;
    box.textContent = '';
    return;
  }
  try {
    const res = await apiFetch('/api/subscriptions/parse', { method: 'POST', body: { input: raw } });
    if (seq !== subState.parseSeq) return;
    subState.detected = { ok: true, input: raw, ...res };
    box.hidden = false;
    box.className = 'sub-detected ok';
    box.textContent = `识别为：${res.source === 'kemono' ? `Kemono · ${res.serviceName || res.service || 'Patreon'}` : (res.displayName || res.sourceName || 'Pixiv')}${res.target ? `（${res.target}）` : ''}`;
  } catch (err) {
    if (seq !== subState.parseSeq) return;
    subState.detected = { ok: false, input: raw, code: err.code || '' };
    box.hidden = false;
    box.className = 'sub-detected error';
    box.textContent = subErrorMessage(err);
  }
}

async function addSubscriptionFromForm() {
  if (subState.addBusy) return;
  const target = $('sub-target').value.trim();
  const note = $('sub-note').value.trim();
  const errBox = $('sub-add-error');
  errBox.hidden = true;
  errBox.textContent = '';
  if (!target) { errBox.textContent = '请输入订阅链接或 ID（Pixiv 用户或 Kemono 创作者）'; errBox.hidden = false; $('sub-target').focus(); return; }
  if (note.length > 40) { errBox.textContent = '备注名不能超过 40 个字符'; errBox.hidden = false; return; }
  subState.addBusy = true;
  const btn = $('btn-sub-add');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '添加中…';
  try {
    // 交给服务端 /api/subscriptions/parse 同款识别逻辑（自动识别 Pixiv / Kemono）
    const body = { input: target };
    if (note) body.name = note;
    const res = await apiFetch('/api/subscriptions', { method: 'POST', body });
    $('sub-target').value = '';
    $('sub-note').value = '';
    $('sub-detected').hidden = true;
    $('sub-detected').textContent = '';
    subState.detected = null;
    if (res?.subscription?.id) {
      subState.activeId = res.subscription.id;
      subState.reveal.clear();
      subState.hideR18 = false;
      subState.workJobs.clear();
      subState.likeErrors.clear();
      await loadSubscriptions();
      toast('已添加订阅', 'ok');
    }
  } catch (err) {
    if (err.code === 'already_subscribed') {
      const existingId = err.existingId || err.details?.existingId;
      const existing = subState.items.find((s) => s.id === existingId) || subState.items.find((s) => String(s.target) === target.replace(/^0+/, ''));
      if (existing) {
        subState.activeId = existing.id;
        subState.reveal.clear();
        subState.workJobs.clear();
        subState.likeErrors.clear();
        renderSubList();
        await loadSubWorks({ reset: true });
        errBox.textContent = `已订阅该用户（@${existing.target}）`;
        errBox.hidden = false;
        toast('已订阅该用户', 'ok');
        return;
      }
      errBox.textContent = '已订阅该用户';
    } else {
      errBox.textContent = subErrorMessage(err);
    }
    errBox.hidden = false;
  } finally {
    subState.addBusy = false;
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

async function toggleSubscription(sub, enabled) {
  try {
    const res = await apiFetch(`/api/subscriptions/${encodeURIComponent(sub.id)}`, { method: 'PATCH', body: { enabled } });
    if (res?.subscription) Object.assign(sub, res.subscription);
    renderSubList();
    if (subState.activeId === sub.id && state.view === 'subscriptions') renderSubDetail();
    toast(enabled ? '已启用订阅' : '已停用订阅（不再自动同步，已有缓存仍可浏览）', 'ok');
  } catch (err) {
    renderSubList();
    toast(`更新订阅失败：${subErrorMessage(err)}`, 'error');
  }
}

async function deleteSubscription(sub) {
  const name = subDisplayName(sub);
  if (!window.confirm(`删除订阅「${name}」？\n将停止同步该订阅；已喜欢并落盘到壁纸库的作品不会删除。`)) return;
  try {
    await apiFetch(`/api/subscriptions/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
    clearSubPollTimers();
    subState.workJobs.clear();
    subState.likeErrors.clear();
    subState.reveal.clear();
    if (subState.activeId === sub.id) subState.activeId = null;
    await loadSubscriptions();
    toast('已删除订阅', 'ok');
  } catch (err) {
    toast(`删除订阅失败：${subErrorMessage(err)}`, 'error');
  }
}

async function refreshActiveSubscription() {
  const id = subState.activeId;
  if (!id || subState.refreshBusy) return;
  subState.refreshBusy = true;
  renderSubDetail();
  try {
    await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}/sync`, { method: 'POST', body: {} });
    subState.reveal.clear();
    subState.refreshBusy = false;
    await loadSubscriptions();
    if (state.view === 'subscriptions') toast('已刷新订阅作品', 'ok');
  } catch (err) {
    subState.refreshBusy = false;
    try { await loadSubscriptions(); } catch { /* ignore */ }
    if (state.view === 'subscriptions') renderSubDetail();
    toast(`刷新失败：${subErrorMessage(err)}`, 'error');
  }
}

// ---------------------------------------------------------------- 事件绑定

function bindSubscriptionEvents() {
  const btn = $('btn-subscriptions');
  if (btn) {
    btn.addEventListener('click', () => {
      if (state.view === 'subscriptions') {
        showView('wallpapers');
      } else {
        showView('subscriptions');
        openSubscriptionsView();
      }
    });
  }
  const form = $('form-sub-add');
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      addSubscriptionFromForm().catch(reportError);
    });
  }
  const siteSelect = $('sub-site-filter');
  if (siteSelect) siteSelect.addEventListener('change', () => { applySubSiteFilter(siteSelect.value).catch(reportError); });
  const backToList = $('btn-sub-back-to-list');
  if (backToList) {
    backToList.addEventListener('click', () => {
      setSubMobilePanel('list');
      const view = $('view-subscriptions');
      if (view && typeof view.scrollIntoView === 'function') view.scrollIntoView({ block: 'start' });
      const activeRow = document.querySelector('#sub-ul .sub-row.active .sub-row-main');
      if (activeRow && typeof activeRow.focus === 'function') activeRow.focus({ preventScroll: true });
    });
  }
  const targetInput = $('sub-target');
  if (targetInput) {
    targetInput.addEventListener('input', () => {
      clearTimeout(subState.parseTimer);
      if (!targetInput.value.trim()) { detectSubscriptionInput().catch(() => {}); return; }
      subState.parseTimer = setTimeout(() => { detectSubscriptionInput().catch(() => {}); }, 320);
    });
  }
  const searchInput = $('sub-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      subState.searchInput = searchInput.value;
      const clear = $('btn-sub-search-clear');
      if (clear) clear.hidden = !searchInput.value;
      clearTimeout(subState.searchTimer);
      const q = searchInput.value.trim().slice(0, 100);
      subState.searchTimer = setTimeout(() => { applySubSearch(q); }, 280);
    });
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(subState.searchTimer);
        applySubSearch(searchInput.value);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        clearSubSearch({ focusInput: true });
      }
    });
  }
  const searchClear = $('btn-sub-search-clear');
  if (searchClear) searchClear.addEventListener('click', () => clearSubSearch({ focusInput: true }));
  bindSubWorkModalEvents();
  // R59：取消喜欢并清除确认模态（非提交表单；关闭/遮罩点击/确认）
  const unlikeDlg = $('dlg-unlike-clear');
  if (unlikeDlg && unlikeDlg.dataset.bound !== '1') {
    unlikeDlg.dataset.bound = '1';
    unlikeDlg.addEventListener('click', (event) => { if (event.target === unlikeDlg && !subState.unlikeClear.busy) unlikeDlg.close(); });
    unlikeDlg.addEventListener('cancel', (event) => { event.preventDefault(); if (!subState.unlikeClear.busy) unlikeDlg.close(); });
  }
  if ($('btn-unlike-clear-cancel')) $('btn-unlike-clear-cancel').addEventListener('click', () => { if (!subState.unlikeClear.busy) $('dlg-unlike-clear')?.close(); });
  if ($('btn-unlike-clear-confirm')) $('btn-unlike-clear-confirm').addEventListener('click', () => { confirmUnlikeClear().catch(reportError); });
}

bindSubscriptionEvents();
