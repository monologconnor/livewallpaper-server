'use strict';

// 多来源订阅 WebUI（Pixiv 用户 + Kemono 创作者；原生 JS；配合 app.js 的 state/apiFetch/$/el/appendQueryParams）。
// 说明：喜欢 = 保存到当前 Profile 壁纸库（本地落盘），不写来源站点收藏；缩略图/头像全部走服务端代理，
// 浏览器不直连上游、不接触 Cookie；R-18 卡片默认不加载封面，用户点击「显示封面」后才请求带 includeR18=1 的 URL。
// 来源名称/识别/支持的服务全部来自服务端 /api/sources 与 /api/subscriptions/parse，不在 UI 写死来源列表。

const subState = {
  items: [],
  activeId: null,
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
  upstream_forbidden: '来源站点拒绝访问（可检查 Cookie/防盗链）',
  cloudflare_blocked: 'Kemono 被 Cloudflare/访问策略拦截（可在服务端配置 KEMONO_COOKIE 或稍后重试）',
  save_queue_full: '保存队列已满，请稍后再试',
  subscription_disabled: '订阅已停用且尚无缓存',
};

const UNSUPPORTED_REASON_LABELS = {
  ugoira: '暂不支持保存动图（ugoira）',
  video_only: '暂不支持纯视频帖子',
  non_image_only: '暂不支持非图片帖子',
  unsupported_attachment: '暂不支持该附件类型',
  incomplete_pages: '页面不完整，暂不可保存',
  pages_unavailable: '页面不可用',
  too_many_pages: '页数超过保存上限',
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

function updateSubCounts() {
  const n = subState.items.length;
  if ($('subscription-count')) $('subscription-count').textContent = String(n);
  if ($('sub-count-label')) $('sub-count-label').textContent = `${n} 个订阅`;
}

function renderSubEmptyMain(message) {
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
  for (const sub of subState.items) {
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
    mainBtn.addEventListener('click', () => selectSubscription(sub.id));

    const toggle = el('input', { type: 'checkbox', 'aria-label': `启用订阅 ${subDisplayName(sub)}` });
    toggle.checked = sub.enabled !== false;
    toggle.addEventListener('change', () => { toggleSubscription(sub, toggle.checked).catch(reportError); });
    const switchLabel = el('label', { className: 'sub-switch', title: '启用/停用（停用后不再自动同步，已有缓存仍可浏览）' }, [toggle, '启用']);

    const del = el('button', { type: 'button', className: 'btn btn-ghost', text: '删除', 'aria-label': `删除订阅 ${subDisplayName(sub)}`, title: '删除订阅（不删除已保存到壁纸库的作品）' });
    del.addEventListener('click', (event) => { event.stopPropagation(); deleteSubscription(sub).catch(reportError); });

    ul.appendChild(el('li', {}, [el('div', { className: `sub-row${active ? ' active' : ''}`, dataset: { subId: sub.id } }, [mainBtn, el('span', { className: 'sub-row-ops' }, [switchLabel, del])])]));
  }
  $('sub-empty').hidden = subState.items.length > 0;
}

async function selectSubscription(id) {
  if (subState.activeId === id && state.view === 'subscriptions') return;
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
  if (!subState.items.some((s) => s.id === subState.activeId)) {
    subState.activeId = subState.items.length > 0 ? subState.items[0].id : null;
    subState.reveal.clear();
    subState.hideR18 = false;
    subState.workJobs.clear();
    subState.likeErrors.clear();
  }
  renderSubList();
  if (state.view === 'subscriptions') {
    if (!subState.activeId) {
      subState.workLoadToken += 1;
      subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: false, error: null, subscription: null, r18Count: 0, stale: false };
      renderSubEmptyMain(subState.items.length > 0 ? '选择左侧订阅查看作品' : '添加一个订阅后，在这里浏览作品。');
    } else if (!subState.works.loading) {
      await loadSubWorks({ reset: true });
    }
  }
}

async function openSubscriptionsView() {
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
  clearSubPollTimers();
  subState.workLoadToken += 1;
  subState.items = [];
  subState.activeId = null;
  subState.sourceStatus = null;
  subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: false, error: null, subscription: null, r18Count: 0, stale: false };
  subState.hideR18 = false;
  subState.reveal.clear();
  subState.workJobs.clear();
  subState.pending.clear();
  subState.likeErrors.clear();
  subState.addBusy = false;
  subState.refreshBusy = false;
  subState.detected = null;
  subState.parseSeq += 1;
  clearTimeout(subState.parseTimer);
  if ($('sub-detected')) { $('sub-detected').hidden = true; $('sub-detected').textContent = ''; }
  if ($('sub-ul')) $('sub-ul').textContent = '';
  if ($('sub-detail')) { $('sub-detail').hidden = true; $('sub-detail').textContent = ''; }
  if ($('sub-works-empty')) { $('sub-works-empty').hidden = false; $('sub-works-empty').textContent = '添加并选择一个订阅后，在这里浏览作品。'; }
  updateSubCounts();
}

async function loadSubWorks({ reset = false } = {}) {
  const id = subState.activeId;
  if (!id) { renderSubEmptyMain('选择左侧订阅查看作品'); return; }
  const profile = state.profile;
  const token = ++subState.workLoadToken;
  const page = reset ? 1 : subState.works.page + 1;
  if (reset) {
    subState.works = { items: [], total: 0, page: 1, pageSize: 24, hasMore: false, loading: true, error: null, subscription: subState.items.find((s) => s.id === id) || null, r18Count: 0, stale: false };
    renderSubDetail();
  } else {
    subState.works.loading = true;
    renderSubPagerState();
  }
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pageSize', '24');
  if (subState.hideR18) params.set('hideR18', '1');
  try {
    const payload = await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}/works?${params.toString()}`);
    if (token !== subState.workLoadToken || profile !== state.profile) return;
    const incoming = Array.isArray(payload.items) ? payload.items : [];
    subState.works = {
      items: reset ? incoming : [...subState.works.items, ...incoming],
      total: payload.total || 0,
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
    detail.appendChild(el('div', { className: 'sub-loading', role: 'status', text: '正在加载作品…' }));
    return;
  }
  if (w.items.length === 0) {
    const box = el('div', { className: 'sub-empty-box' }, [
      el('div', { text: sub.lastError ? '暂时无法读取该用户的作品' : '该用户暂无可显示的作品' }),
      el('div', { className: 'sub-head-sub', text: sub.lastError ? '请按上方提示重试，或检查服务端该来源的配置。' : '可能尚未同步，或该创作者没有公开的可用作品。' }),
    ]);
    detail.appendChild(box);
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
}

function getWorkUiState(work) {
  const sid = work.sourceId;
  if (subState.pending.get(sid) === 'posting') {
    return { kind: 'busy', label: '保存中…', disabled: true, progress: null, error: null };
  }
  if (work.saved || work.saveState === 'saved') {
    return { kind: 'saved', label: work.inLibrary === false ? '已保存 · 刷新库中' : '✓ 已喜欢 · 已落盘', disabled: true, progress: work.progress || null, error: null };
  }
  if (work.supported === false) {
    return { kind: 'unsupported', label: '不支持保存', disabled: true, progress: null, error: null, title: unsupportedReasonText(work) };
  }
  let job = subState.workJobs.get(sid) || null;
  if (!job && (work.saveState === 'queued' || work.saveState === 'downloading' || work.saveState === 'failed')) {
    job = {
      status: work.saveState === 'failed' ? 'failed' : work.saveState === 'queued' ? 'queued' : 'running',
      progress: work.progress || null,
      error: work.error || null,
    };
  }
  const likeErr = subState.likeErrors.get(sid);
  if (likeErr) return { kind: 'failed', label: '重试保存', disabled: false, progress: null, error: likeErr };
  if (job) {
    if (job.status === 'failed') {
      return { kind: 'failed', label: '重试保存', disabled: false, progress: job.progress || null, error: job.error || { code: 'download_failed', message: '保存失败' } };
    }
    const done = job.progress && Number.isFinite(Number(job.progress.done)) ? Number(job.progress.done) : 0;
    const total = job.progress && Number.isFinite(Number(job.progress.total)) ? Number(job.progress.total) : (Number(work.pageCount) || 0);
    return { kind: 'busy', label: total > 0 ? `下载中 ${done}/${total}` : '保存中…', disabled: true, progress: { done, total }, error: null };
  }
  return { kind: 'idle', label: '喜欢该作品', disabled: false, progress: null, error: null };
}

function updateSubCardState(sourceId) {
  const card = $('sub-detail')?.querySelector(`.sub-card[data-source-id="${sourceId}"]`);
  if (!card) return;
  const work = subState.works.items.find((w) => w.sourceId === sourceId);
  if (!work) return;
  const ui = getWorkUiState(work);
  const btn = card.querySelector('.sub-like-btn');
  const errBox = card.querySelector('.sub-work-error');
  const prog = card.querySelector('.sub-work-progress');
  if (btn) {
    btn.textContent = ui.label;
    btn.disabled = ui.disabled;
    btn.classList.toggle('saved', ui.kind === 'saved');
    btn.classList.toggle('failed', ui.kind === 'failed');
    btn.title = ui.kind === 'unsupported' ? (ui.title || '暂不支持保存') : '';
    btn.setAttribute('aria-label', `${ui.label}${ui.title ? `（${ui.title}）` : ''}：${work.title}`);
  }
  if (errBox) {
    if (ui.error) {
      errBox.hidden = false;
      errBox.textContent = subErrorMessage(ui.error);
      errBox.title = errBox.textContent;
    } else {
      errBox.hidden = true;
      errBox.textContent = '';
    }
  }
  if (prog) {
    if (ui.kind === 'busy' && ui.progress && ui.progress.total > 0) {
      prog.hidden = false;
      prog.textContent = `进度 ${ui.progress.done}/${ui.progress.total}`;
    } else {
      prog.hidden = true;
      prog.textContent = '';
    }
  }
  const savedBadge = card.querySelector('.sub-thumb-saved');
  if (savedBadge) savedBadge.hidden = !(work.saved || work.saveState === 'saved');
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
    const img = el('img', { src: proxySubUrl(work.thumbUrl), alt: r18 ? 'R-18 内容' : (work.title || ''), loading: 'lazy', decoding: 'async' });
    img.addEventListener('error', () => {
      img.replaceWith(el('div', { className: 'sub-loading', text: '缩略图加载失败' }));
    }, { once: true });
    thumb.appendChild(img);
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
  } else {
    thumb.appendChild(el('div', { className: 'sub-loading', text: '暂无封面' }));
  }
  if (!unsupported) {
    if (revealed) {
      if (r18) thumb.appendChild(el('span', { className: 'sub-thumb-badge r18', text: 'R-18' }));
      else thumb.appendChild(el('span', { className: 'sub-thumb-badge', text: work.workType === 'manga' ? '漫画' : work.source === 'kemono' ? 'Kemono' : '插画' }));
    }
    if (Number(work.pageCount) > 0) thumb.appendChild(el('span', { className: 'sub-thumb-pages', text: `×${work.pageCount}`, title: `共 ${work.pageCount} 页` }));
  }
  const savedBadge = el('span', { className: 'sub-thumb-saved', text: '已保存' });
  savedBadge.hidden = !(work.saved || work.saveState === 'saved');
  thumb.appendChild(savedBadge);
  card.appendChild(thumb);

  const metaBits = [];
  if (work.author) metaBits.push(work.author);
  if (Number(work.pageCount) > 0) metaBits.push(`${work.pageCount} 页`);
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
  body.appendChild(el('div', { className: 'sub-card-foot' }, [prog, errBox, btn]));
  card.appendChild(body);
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
  if (ui.kind === 'busy' && ui.progress && ui.progress.total > 0) {
    prog.hidden = false;
    prog.textContent = `进度 ${ui.progress.done}/${ui.progress.total}`;
  }
  return card;
}

function markWorkSaved(sourceId, result) {
  const work = subState.works.items.find((w) => w.sourceId === sourceId);
  if (!work) return;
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

function refreshLibraryAfterSave() {
  // 不切换视图、不自动播放；仅刷新库数据，让「壁纸」页与顶部计数立刻出现新 Work
  Promise.allSettled([
    typeof loadWallpapers === 'function' ? loadWallpapers() : Promise.resolve(),
    typeof loadHealth === 'function' ? loadHealth() : Promise.resolve(),
  ]).catch(() => {});
}

async function likeWork(subId, work) {
  const sourceId = work.sourceId;
  if (!subId) return;
  if (subState.pending.get(sourceId) === 'posting') return;
  const profile = state.profile;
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
      toast('已落盘到壁纸库', 'ok');
      refreshLibraryAfterSave();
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
        subState.likeErrors.set(sourceId, { code: 'job_lost', message: '保存任务记录已丢失（服务可能已重启），请重试保存' });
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
      if (job) { subState.workJobs.set(sourceId, job); updateSubCardState(sourceId); }
      const timer = setTimeout(tick, 800);
      subState.jobTimers.set(jobId, timer);
      return;
    }
    if (job.status === 'done') {
      const result = job.result || { saved: true, inLibrary: true, workId: job.workId, progress: job.progress };
      markWorkSaved(sourceId, result);
      updateSubCardState(sourceId);
      toast(result.alreadySaved ? '该作品已在壁纸库中' : '已落盘到壁纸库', 'ok');
      refreshLibraryAfterSave();
      return;
    }
    if (job.status === 'failed') {
      subState.workJobs.set(sourceId, job);
      const work = subState.works.items.find((w) => w.sourceId === sourceId);
      if (work) {
        work.saveState = 'failed';
        work.saved = false;
        work.inLibrary = false;
        work.error = job.error || { code: 'download_failed', message: '保存失败' };
        work.progress = job.progress || null;
      }
      updateSubCardState(sourceId);
      const e = job.error || { code: 'download_failed', message: '保存失败' };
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
  const targetInput = $('sub-target');
  if (targetInput) {
    targetInput.addEventListener('input', () => {
      clearTimeout(subState.parseTimer);
      if (!targetInput.value.trim()) { detectSubscriptionInput().catch(() => {}); return; }
      subState.parseTimer = setTimeout(() => { detectSubscriptionInput().catch(() => {}); }, 320);
    });
  }
}

bindSubscriptionEvents();
