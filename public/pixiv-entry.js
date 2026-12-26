'use strict';

// R61.4：WebUI 顶栏的「Pixiv 登录」入口（独立轻量脚本，不改动现有 app.js/subscriptions.js 关键逻辑）。
// - 链接始终新标签打开服务端托管登录页 `/pixiv-login.html?profile=<当前 Profile>`（系统浏览器完成 OAuth，不再依赖客户端内嵌 WebView）；
// - 轻量读取 `/api/sources/pixiv/auth/status`（带当前 X-Profile）更新入口文字为「Pixiv 账号」；失败静默不阻塞旧 UI；
// - 当前 Profile 来源：优先 #profile-select 的值，其次 localStorage['lw.profile']，回退 default；服务端仍会做白名单校验。
(() => {
  const PROFILE_RE = /^(default|pr_[0-9a-f]{8})$/;
  const PROFILE_KEY = 'lw.profile';
  const TOKEN_KEY = 'nas-token';
  let seq = 0;
  let lastProfile = '';

  function $(id) { return document.getElementById(id); }
  function readProfile() {
    // localStorage['lw.profile'] 是现有 WebUI 的当前 Profile 真源（select 在异步 loadProfiles 完成前可能仍是旧值/default）；
    // 因此优先读保存值，回退 #profile-select，再回退 default。
    let saved = '';
    try { saved = String(localStorage.getItem(PROFILE_KEY) || '').trim(); } catch { saved = ''; }
    if (PROFILE_RE.test(saved)) return saved;
    const sel = $('profile-select');
    const fromSel = sel && typeof sel.value === 'string' ? sel.value.trim() : '';
    if (PROFILE_RE.test(fromSel)) return fromSel;
    return 'default';
  }
  function updateHref(profile) {
    const a = $('pixiv-login-entry');
    if (!a) return;
    a.setAttribute('href', `/pixiv-login.html?profile=${encodeURIComponent(profile)}`);
  }
  function setLoggedIn(profile, loggedIn, status) {
    const a = $('pixiv-login-entry');
    if (!a || readProfile() !== profile) return;
    const oauth = loggedIn === true && status && status.authMethod === 'oauth';
    a.textContent = oauth ? 'Pixiv 账号' : 'Pixiv 登录';
    a.classList.toggle('pixiv-logged-in', oauth);
    const accountName = oauth && status && status.account && typeof status.account.name === 'string' ? status.account.name.slice(0, 80) : '';
    a.title = oauth ? `Pixiv 已登录${accountName ? `：${accountName}` : ''}（点击打开账号页）` : 'Pixiv 账号登录（在新标签打开服务端登录页）';
    a.setAttribute('aria-label', a.title);
  }
  async function refresh(profile, { force = false } = {}) {
    const a = $('pixiv-login-entry');
    if (!a) return;
    if (!force && profile === lastProfile && a.dataset.statusChecked === '1') return;
    lastProfile = profile;
    updateHref(profile);
    const my = ++seq;
    a.setAttribute('aria-busy', 'true');
    try {
      const headers = { 'X-Profile': profile, 'Accept': 'application/json' };
      let nasToken = '';
      try { nasToken = localStorage.getItem(TOKEN_KEY) || ''; } catch { nasToken = ''; }
      if (nasToken) headers['Authorization'] = `Bearer ${nasToken}`;
      const res = await fetch('/api/sources/pixiv/auth/status', { headers, cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) return;
      const status = await res.json();
      if (my !== seq) return;
      if (readProfile() !== profile) return;
      a.dataset.statusChecked = '1';
      setLoggedIn(profile, status && status.loggedIn === true, status);
    } catch {
      // 状态查询失败不影响旧 WebUI；入口保持「Pixiv 登录」默认文字与当前 profile 链接。
    } finally {
      if (my === seq) a.removeAttribute('aria-busy');
    }
  }
  function onProfileMaybeChanged() {
    const p = readProfile();
    if (p !== lastProfile) {
      lastProfile = p;
      const a = $('pixiv-login-entry');
      if (a) { a.textContent = 'Pixiv 登录'; a.classList.remove('pixiv-logged-in'); a.removeAttribute('data-status-checked'); }
      refresh(p, { force: true });
    }
  }
  function init() {
    const a = $('pixiv-login-entry');
    if (!a) return;
    updateHref(readProfile());
    // 点击时同步 href，确保在 Profile 切换后的任何时刻打开的都是当前 Profile 的登录页。
    a.addEventListener('click', () => { updateHref(readProfile()); });
    window.addEventListener('focus', () => { refresh(readProfile(), { force: true }); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(readProfile(), { force: true }); });
    const sel = $('profile-select');
    if (sel) sel.addEventListener('change', onProfileMaybeChanged);
    window.addEventListener('storage', (e) => { if (e.key === PROFILE_KEY) onProfileMaybeChanged(); });
    refresh(readProfile(), { force: true });
    // 轻量轮询：登录页在新标签完成后，回到 WebUI 最迟 ~10s 内文字变为「Pixiv 账号」；hidden 暂停。
    setInterval(() => { if (!document.hidden) refresh(readProfile(), { force: true }); }, 10000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
