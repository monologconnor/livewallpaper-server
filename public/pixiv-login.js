'use strict';

// LiveWallpaper NAS — 服务端托管 Pixiv OAuth 登录页（零依赖、无外链资源、无 innerHTML）。
// 安全约定：
//   - OAuth state / code / token 从不写入 URL、localStorage、sessionStorage、cookie 或日志；state 仅保存在本页 JS 内存；
//   - 页面只显示服务端 auth/status 返回的安全字段（account/name/userId/avatarUrl/tokenExpiresAt/authMethod），绝不显示 token/refresh/cookie；
//   - 所有来自服务端/账号的数据都通过 textContent / createElement 插入；不使用 innerHTML；
//   - 所有 API 请求带 X-Profile（来自 URL ?profile=，默认 default；格式校验 + 服务端白名单双重校验）；
//   - NAS AUTH_TOKEN 开启时：若请求 401 unauthorized，则显示内存令牌输入框（只保存在当前页面内存，不写浏览器存储/URL）。
(() => {
  const PROFILE_RE = /^(default|pr_[0-9a-f]{8})$/;
  const params = new URLSearchParams(window.location.search);
  const rawProfile = (params.get('profile') || '').trim();
  const profile = rawProfile || 'default';
  const profileValid = PROFILE_RE.test(profile);
  const langRaw = String(params.get('lang') || '').toLowerCase();
  const lang = langRaw === 'zh' ? 'zh' : langRaw === 'en' ? 'en' : ((navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en');

  const I18N = {
    zh: {
      pageTitle: 'Pixiv 登录 · LiveWallpaper NAS',
      appName: 'LiveWallpaper NAS', subtitle: 'Pixiv 账号登录', title: '登录 Pixiv',
      intro: '在 Pixiv 官方页面完成登录，然后把回调地址或授权码粘贴到下面。授权只在本机 NAS 服务端完成，浏览器不会接触 Pixiv 的 token。',
      profileLabel: '当前 Profile', checking: '正在检查登录状态…',
      retry: '重试', retryStatus: '重新检查登录状态',
      tokenTitle: '需要 NAS 访问令牌',
      tokenDesc: '此 NAS 开启了访问令牌保护。请输入 WebUI 使用的访问令牌（仅保存在当前页面内存中，不会写入地址栏或浏览器存储）。',
      tokenLabel: 'NAS 访问令牌', tokenRequired: '请输入访问令牌。', tokenInvalid: '访问令牌不正确，请重试。', tokenRetryBusy: '正在验证…',
      loggedInTitle: '已登录 Pixiv',
      loggedInNote: '登录凭据只保存在本 NAS 服务端。可以关闭此页面；桌面客户端会自动识别登录状态。退出登录只清除本 Profile 的 OAuth 凭据，不删除壁纸。',
      logout: '退出登录', loggingOut: '正在退出…', logoutSuccess: '已退出 Pixiv 登录。', accountFallback: 'Pixiv 账号', methodOAuth: 'OAuth 登录（PKCE）', expiresAt: '访问令牌有效期至 {time}',
      reloginNeeded: 'Pixiv 登录已失效，请重新发起登录。',
      cookieNote: '检测到旧网页登录态：仅可用于公开/旧网页浏览，关注、收藏等账号操作需要重新使用 OAuth 登录。',
      step1Title: '打开 Pixiv 登录页',
      step1Desc: '点击下面的按钮，在新标签页打开 Pixiv 官方登录页并完成登录。此页面会保留本次登录的 state（仅内存，不写入浏览器存储）。',
      step1Hint: '如果浏览器提示无法打开外部应用，或者跳转到带 code= 的回跳地址（可能是无法访问的地址），请复制完整地址栏 URL，或其中的授权码，回到本页面粘贴。当前 Pixiv 流程登录后可能出现空白页、停在 accounts.pixiv.net/post-redirect，或提示打开 pixiv://，这是正常现象；post-redirect 地址本身不含 code，不要直接粘贴它——请按下方「遇到白屏 / 停在 post-redirect？」步骤获取带 code 的回调地址。',
      openProvider: '打开 Pixiv 登录页', openingProvider: '正在准备登录…', loginStarting: '正在生成登录请求…', loginStarted: '已生成登录请求，请在新标签页完成 Pixiv 登录，然后粘贴回调地址或授权码。',
      popupBlockedHint: '没有自动打开新标签页？点击下面的链接手动打开：', openProviderLink: '手动打开 Pixiv 登录页（新标签）', copyLink: '复制链接', linkCopied: '登录链接已复制。', copyFailed: '复制失败，请长按/选中上方链接手动复制。',
      step2Title: '粘贴回调地址或授权码',
      step2Desc: '把 Pixiv 回跳后的完整地址粘贴到下面（也可以只粘贴 code 参数的值），然后点击“完成登录”。授权码只会发送给你当前连接的这个 NAS。支持 callback URL、pixiv://account/login?...&code=...、含 code 的 return_to 包装地址，或裸授权码。',
      callbackLabel: '回调地址或授权码',
      callbackHelp: '支持完整回调 URL 或裸授权码。不要粘贴到聊天/第三方网站，也不要保存在公共设备上。',
      callbackPlaceholder: 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?code=…&state=…',
      completeLogin: '完成登录', completingLogin: '正在完成登录…', loggingIn: '正在向 Pixiv 验证授权…', loginSuccess: '登录成功，已保存 Pixiv 账号（凭据仅保存在服务端）。',
      loginIncomplete: '登录请求已提交，但服务端尚未显示已登录，请重试或重新发起登录。',
      restartLogin: '重新发起登录',
      helpSummary: '遇到白屏 / 停在 post-redirect？点这里查看复制回调地址的步骤',
      helpIntro: '当前 Pixiv 登录流程中，登录完成后出现空白页、停在 accounts.pixiv.net/post-redirect?...、或提示打开 pixiv:// 属于正常现象，并不代表登录失败。post-redirect 地址本身通常不含 code（只有 return_to / code_challenge 等参数），不能用于换取登录；请不要把它直接粘贴到下面。',
      helpDirect: '情况 A：如果地址栏已经是 https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?...&code=... 或 pixiv://account/login?...&code=...，请整段复制并粘贴到下面。',
      helpF12Intro: '情况 B：如果停在白屏 / post-redirect / 只有 pixiv:// 打开提示，或地址栏里没有 code=，请在新打开的 Pixiv 登录标签页里按 F12 获取回调地址：',
      helpF12a: '在新打开的 Pixiv 登录标签页按 F12（Chrome / Edge 开发者工具；不是在本 NAS 登录页按）。选择「网络 / Network」，勾选「保留日志 / Preserve log」。',
      helpF12b: '保持该标签页开发者工具打开；回到本页面点击「重新发起登录」或「打开 Pixiv 登录页」，再在新的 Pixiv 标签页完整登录一次。筛选框留空或输入 callback（筛选类型要选「全部 / All」，不要只选 Fetch/XHR）。',
      helpF12c: '在新标签页的请求列表中找到名称以 callback 开头的请求（类型 document，可能标红/失败）→ 右键 → 复制 → 复制链接地址。把该完整 URL（应含 code=...，最好也含 state=...）粘贴到本页，点「完成登录」。',
      helpReminder: '提醒：DevTools 必须开在「新打开的 Pixiv 登录标签页」并保持 Preserve log；在 NAS 登录页按 F12 看不到 callback 请求。若提示 pixiv:// 打开应用但无法打开，不用等待，直接按上述方法复制回调 URL。登录 state 有效期 10 分钟且一次性；过期或已使用后需重新发起登录。',
      helpMobile: '手机/平板可能没有 F12：可以在电脑浏览器打开同一个 NAS 登录页，对同一个 Profile 完成一次登录；token 只保存在 NAS 服务端的该 Profile，之后同一 Profile 的手机和桌面会共用登录状态。',
      securityTitle: '安全提示',
      securityDesc: '授权码只会提交到当前连接的本机/NAS 服务端，由服务端换取并保存 Pixiv token；本页面不会显示、记录或持久化 token、refresh token 或 Cookie，也不会把授权码/state 写入地址栏或浏览器存储。',
      securityDesc2: '如果这个页面不是通过你信任的 NAS 地址打开的，请不要粘贴任何授权码。登录完成后请在 Pixiv 账号安全设置中检查已授权应用。',
      footerNote: '登录凭据仅保存在当前 Profile 的服务端目录。退出登录只清除 Pixiv OAuth 凭据，不会删除壁纸或收藏记录。',
      invalidProfile: '无效的 Profile 参数：{profile}。请从 WebUI 重新打开登录页（或使用 profile=default）。',
      errNetwork: '无法连接 NAS 服务，请检查网络后重试。',
      errStatus: '无法读取登录状态，请稍后重试。',
      errLoginExpired: '登录会话已过期，请点击“重新发起登录”。',
      errLoginStateInvalid: '登录状态无效或已使用，请点击“重新发起登录”。',
      errAuthFailed: 'Pixiv 授权失败，请重新发起登录后再试。',
      errAuthRequired: '需要重新登录 Pixiv 账号（OAuth）。',
      errRateLimited: 'Pixiv 请求过于频繁，请稍后重试。',
      errRateLimitedNas: 'NAS 请求过于频繁，请稍后重试。',
      errInvalidInput: '请粘贴完整回调地址或授权码。',
      errUnexpected: '操作失败，请稍后重试。',
      errHttp: '请求失败（HTTP {status}）。', needRestart: '请重新发起登录后重试。', detailSuffix: '（{message}）',
    },
    en: {
      pageTitle: 'Pixiv Sign-in · LiveWallpaper NAS',
      appName: 'LiveWallpaper NAS', subtitle: 'Pixiv account sign-in', title: 'Sign in to Pixiv',
      intro: 'Sign in on Pixiv’s official page, then paste the callback URL or authorization code below. The exchange happens only on your NAS server; this browser never sees Pixiv tokens.',
      profileLabel: 'Current Profile', checking: 'Checking sign-in status…',
      retry: 'Retry', retryStatus: 'Check sign-in status again',
      tokenTitle: 'NAS access token required',
      tokenDesc: 'This NAS is protected by an access token. Enter the access token used by the WebUI. It stays in this page’s memory only and is never written to the URL or browser storage.',
      tokenLabel: 'NAS access token', tokenRequired: 'Enter the access token.', tokenInvalid: 'Incorrect access token. Try again.', tokenRetryBusy: 'Verifying…',
      loggedInTitle: 'Signed in to Pixiv',
      loggedInNote: 'Credentials are stored only on this NAS server. You may close this page; the desktop client will detect the sign-in automatically. Signing out removes only this Profile’s OAuth credentials and does not delete wallpapers.',
      logout: 'Sign out', loggingOut: 'Signing out…', logoutSuccess: 'Signed out of Pixiv.', accountFallback: 'Pixiv account', methodOAuth: 'OAuth sign-in (PKCE)', expiresAt: 'Access token valid until {time}',
      reloginNeeded: 'Your Pixiv sign-in has expired. Please start again.',
      cookieNote: 'A legacy web cookie login was detected. It can browse public/legacy pages only; following, bookmarks and other account actions require OAuth sign-in.',
      step1Title: 'Open the Pixiv sign-in page',
      step1Desc: 'Click the button below to open Pixiv’s official sign-in page in a new tab. This page keeps the login state in memory only (never in browser storage).',
      step1Hint: 'If the browser cannot open an external app, or redirects to a callback URL with code= that cannot be reached, copy the full address-bar URL (or just the code) and paste it here. In Pixiv’s current flow a blank page, stopping on accounts.pixiv.net/post-redirect, or a pixiv:// prompt is normal; post-redirect itself has no code — do not paste it alone. Follow “Blank page / stuck on post-redirect?” below to copy the callback URL containing code.',
      openProvider: 'Open Pixiv sign-in page', openingProvider: 'Preparing sign-in…', loginStarting: 'Creating sign-in request…', loginStarted: 'Sign-in request created. Finish signing in on Pixiv, then paste the callback URL or authorization code.',
      popupBlockedHint: 'New tab did not open automatically? Use this link:', openProviderLink: 'Open Pixiv sign-in page manually (new tab)', copyLink: 'Copy link', linkCopied: 'Sign-in link copied.', copyFailed: 'Copy failed. Select and copy the link manually.',
      step2Title: 'Paste the callback URL or authorization code',
      step2Desc: 'Paste the full URL Pixiv redirected to (or just the code value), then click “Complete sign-in”. The code is sent only to this NAS you are connected to. Accepts callback URLs, pixiv://account/login?...&code=..., return_to wrappers containing code, or a bare authorization code.',
      callbackLabel: 'Callback URL or authorization code',
      callbackHelp: 'Accepts a full callback URL or a bare authorization code. Do not paste it into chats/third-party sites or save it on shared devices.',
      callbackPlaceholder: 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?code=…&state=…',
      completeLogin: 'Complete sign-in', completingLogin: 'Completing sign-in…', loggingIn: 'Verifying authorization with Pixiv…', loginSuccess: 'Signed in successfully. Your Pixiv account is saved on the server only.',
      loginIncomplete: 'The request was submitted, but the server does not report a signed-in session yet. Retry or start again.',
      restartLogin: 'Start sign-in again',
      helpSummary: 'Blank page or stuck on post-redirect? See how to copy the callback URL',
      helpIntro: 'In Pixiv’s current sign-in flow, a blank page after login, stopping on accounts.pixiv.net/post-redirect?..., or a prompt to open pixiv:// is normal and does not mean login failed. The post-redirect URL itself usually has no code (only parameters such as return_to / code_challenge) and cannot be exchanged for a login. Do not paste it alone below.',
      helpDirect: 'Case A: if the address bar already shows https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?...&code=... or pixiv://account/login?...&code=..., copy the entire URL and paste it below.',
      helpF12Intro: 'Case B: if you are stuck on a blank page / post-redirect / only a pixiv:// prompt, or there is no code= in the address bar, open F12 on the newly opened Pixiv sign-in tab to find the callback request:',
      helpF12a: 'Press F12 in the newly opened Pixiv sign-in tab (Chrome / Edge DevTools — not on this NAS login page). Open the Network panel and enable Preserve log.',
      helpF12b: 'Keep DevTools open on that tab; return to this page and click “Start sign-in again” or “Open Pixiv sign-in page”, then finish signing in once more in the new Pixiv tab. Leave the filter empty or type callback (select the All request type, not just Fetch/XHR).',
      helpF12c: 'In the new tab’s request list, find the request whose name starts with callback (type document; it may be red/failed) → right-click → Copy → Copy link address. Paste that full URL (it should contain code=..., preferably state=... too) here and click “Complete sign-in”.',
      helpReminder: 'Note: DevTools must be open on the newly opened Pixiv sign-in tab with Preserve log enabled; pressing F12 on the NAS login page will not show the callback request. If a pixiv:// app prompt appears but the app cannot open, do not wait for it — copy the callback URL as above. The login state expires after 10 minutes and is single-use; if expired or already used, start sign-in again.',
      helpMobile: 'Phones/tablets may not have F12: open the same NAS login page in a desktop browser and complete sign-in once for the same Profile. The token stays on the NAS server for that Profile, and the same Profile is shared by mobile and desktop afterwards.',
      securityTitle: 'Security notes',
      securityDesc: 'The authorization code is submitted only to this NAS server, which exchanges and stores Pixiv tokens. This page never displays, logs or persists tokens, refresh tokens or cookies, and never puts the code/login state in the URL or browser storage.',
      securityDesc2: 'Do not paste any authorization code if this page was not opened from a NAS address you trust. After signing in, review authorized apps in your Pixiv account security settings.',
      footerNote: 'Credentials are stored only in the current Profile’s server directory. Signing out removes only Pixiv OAuth credentials; wallpapers and favorites are kept.',
      invalidProfile: 'Invalid Profile parameter: {profile}. Reopen the sign-in page from the WebUI (or use profile=default).',
      errNetwork: 'Cannot reach the NAS. Check your network and try again.',
      errStatus: 'Could not read sign-in status. Please try again.',
      errLoginExpired: 'The sign-in session expired. Click “Start sign-in again”.',
      errLoginStateInvalid: 'The sign-in state is invalid or was already used. Click “Start sign-in again”.',
      errAuthFailed: 'Pixiv authorization failed. Start sign-in again and retry.',
      errAuthRequired: 'Pixiv OAuth sign-in is required.',
      errRateLimited: 'Pixiv is rate limiting requests. Try again later.',
      errRateLimitedNas: 'The NAS is rate limiting requests. Try again later.',
      errInvalidInput: 'Paste the full callback URL or authorization code.',
      errUnexpected: 'Something went wrong. Try again.',
      errHttp: 'Request failed (HTTP {status}).', needRestart: 'Start sign-in again and retry.', detailSuffix: ' ({message})',
    },
  };
  function t(key) { return (I18N[lang] && I18N[lang][key]) || I18N.zh[key] || key; }
  const $ = (id) => document.getElementById(id);
  const dom = {
    notice: $('notice'), success: $('notice-success'), retryWrap: $('status-retry-wrap'), retryStatus: $('status-retry-btn'), loading: $('status-loading'),
    tokenGate: $('token-gate'), tokenInput: $('access-token-input'), tokenRetry: $('token-retry-btn'), tokenError: $('token-error'),
    accountView: $('account-view'), avatar: $('account-avatar'), accountName: $('account-name'), accountId: $('account-id'), accountMethod: $('account-method'), accountExpiry: $('account-expiry'), logout: $('logout-btn'), logoutText: $('logout-btn-text'),
    loginView: $('login-view'), cookieNote: $('cookie-note'), openBtn: $('open-pixiv-btn'), openText: $('open-pixiv-btn-text'), actionStatus: $('action-status'),
    pendingLogin: $('pending-login'), pendingLink: $('pending-login-link'), copyBtn: $('copy-link-btn'),
    callbackInput: $('callback-input'), callbackError: $('callback-error'), completeBtn: $('complete-login-btn'), completeText: $('complete-login-btn-text'), restartBtn: $('restart-login-btn'),
    profileName: $('profile-name'), langZh: $('lang-zh'), langEn: $('lang-en'),
  };
  let currentStatus = null;
  let pendingState = null;      // 仅 JS 内存；绝不持久化/写入 URL/DOM 属性
  let pendingLoginUrl = null;
  let busyAction = '';          // '' | 'start' | 'exchange' | 'logout' | 'token'
  let nasToken = '';            // 仅内存（NAS AUTH_TOKEN 可选）
  let statusLoaded = false;

  class ApiError extends Error {
    constructor(message, code, status, details) { super(message); this.name = 'ApiError'; this.code = code || 'error'; this.status = status || 0; this.details = details || null; }
  }

  function safeMessage(err) {
    const code = err && err.code ? String(err.code) : '';
    const detail = err && err.message ? String(err.message).slice(0, 240) : '';
    if (code === 'network') return t('errNetwork');
    if (code === 'pixiv_login_expired') return t('errLoginExpired');
    if (code === 'pixiv_login_state_invalid') return t('errLoginStateInvalid');
    if (code === 'pixiv_auth_failed') return t('errAuthFailed') + (detail && /Pixiv|认证|授权|HTTP|失败|failed/i.test(detail) ? '' : '');
    if (code === 'auth_required') return t('errAuthRequired');
    if (code === 'rate_limited') return t('errRateLimited');
    if (code === 'invalid_profile' || code === 'profile_not_found' || code === 'profile_conflict') return t('invalidProfile').replace('{profile}', String(profile).slice(0, 64));
    if (code === 'unauthorized') return '';
    if (code === 'upstream_timeout' || code === 'upstream_error' || code === 'upstream_unreachable' || code === 'proxy_unreachable' || code === 'proxy_timeout') return t('errNetwork') + (detail ? t('detailSuffix').replace('{message}', detail) : '');
    if (err && err.status) return t('errHttp').replace('{status}', String(err.status)) + (detail ? t('detailSuffix').replace('{message}', detail) : '');
    return t('errUnexpected') + (detail ? t('detailSuffix').replace('{message}', detail) : '');
  }

  function showErrorNotice(msg) { dom.notice.textContent = msg; dom.notice.hidden = !msg; if (msg) dom.success.hidden = true; }
  function showSuccessNotice(msg) { dom.success.textContent = msg; dom.success.hidden = !msg; if (msg) dom.notice.hidden = true; }
  function hideNotices() { dom.notice.hidden = true; dom.notice.textContent = ''; dom.success.hidden = true; dom.success.textContent = ''; dom.retryWrap.hidden = true; }
  function setActionStatus(msg) { dom.actionStatus.textContent = msg; }
  function showCallbackError(msg) { dom.callbackError.textContent = msg; dom.callbackError.hidden = !msg; if (msg) dom.callbackInput.setAttribute('aria-invalid', 'true'); else dom.callbackInput.removeAttribute('aria-invalid'); }
  function hideCallbackError() { showCallbackError(''); }

  function applyLanguage() {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title = t('pageTitle');
    document.querySelectorAll('[data-i18n]').forEach((node) => { node.textContent = t(node.getAttribute('data-i18n')); });
    dom.callbackInput.placeholder = t('callbackPlaceholder');
    const q = `?profile=${encodeURIComponent(profile)}&lang=`;
    dom.langZh.href = `${q}zh`; dom.langEn.href = `${q}en`;
    dom.langZh.setAttribute('aria-current', lang === 'zh' ? 'true' : 'false');
    dom.langEn.setAttribute('aria-current', lang === 'en' ? 'true' : 'false');
  }

  function setBusy(action) { busyAction = action || ''; updateButtons(); }
  function updateButtons() {
    const oauth = !!(currentStatus && currentStatus.loggedIn === true && currentStatus.authMethod === 'oauth');
    dom.openBtn.disabled = !!busyAction || oauth || !profileValid;
    dom.completeBtn.disabled = !!busyAction || !pendingState || !dom.callbackInput.value.trim() || !profileValid;
    dom.logout.disabled = !!busyAction || !profileValid;
    dom.restartBtn.disabled = !!busyAction || !profileValid;
    dom.copyBtn.disabled = !pendingLoginUrl || !!busyAction;
    dom.tokenRetry.disabled = !!busyAction || !profileValid;
    dom.retryStatus.disabled = !!busyAction || !profileValid;
    dom.openText.textContent = t(busyAction === 'start' ? 'openingProvider' : 'openProvider');
    dom.completeText.textContent = t(busyAction === 'exchange' ? 'completingLogin' : 'completeLogin');
    dom.logoutText.textContent = t(busyAction === 'logout' ? 'loggingOut' : 'logout');
    if (busyAction === 'token') dom.tokenRetry.textContent = t('tokenRetryBusy'); else dom.tokenRetry.textContent = t('retry');
  }

  function resetFlow() {
    pendingState = null; pendingLoginUrl = null;
    dom.pendingLogin.hidden = true; dom.pendingLink.removeAttribute('href'); dom.pendingLink.textContent = '';
    dom.callbackInput.value = '';
    hideCallbackError(); dom.restartBtn.hidden = true; setActionStatus('');
    updateButtons();
  }

  async function apiRequest(path, { method = 'GET', body } = {}) {
    const headers = { 'X-Profile': profile, 'Accept': 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (nasToken) headers['Authorization'] = `Bearer ${nasToken}`;
    let res;
    try { res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'same-origin' }); }
    catch { throw new ApiError(t('errNetwork'), 'network', 0); }
    let data = null; const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!res.ok) {
      const eo = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : {};
      const code = typeof eo.code === 'string' ? eo.code : `http_${res.status}`;
      if (res.status === 401 && code === 'unauthorized') showTokenGate();
      throw new ApiError(typeof eo.message === 'string' ? eo.message : '', code, res.status, eo);
    }
    return data;
  }

  function showTokenGate() {
    dom.loading.hidden = true; dom.accountView.hidden = true; dom.loginView.hidden = true; dom.tokenGate.hidden = false;
    dom.retryWrap.hidden = true; dom.notice.hidden = true;
    dom.tokenError.hidden = true;
    setTimeout(() => { try { dom.tokenInput.focus(); } catch { /* ignore */ } }, 0);
  }

  function renderAvatar(status) {
    dom.avatar.replaceChildren();
    const name = status && status.account && typeof status.account.name === 'string' ? status.account.name : '';
    const initial = (name || 'P').trim().slice(0, 1).toUpperCase() || 'P';
    const fallback = () => { dom.avatar.replaceChildren(); const span = document.createElement('span'); span.textContent = initial; span.setAttribute('aria-hidden', 'true'); dom.avatar.appendChild(span); };
    const url = status && status.account && typeof status.account.avatarUrl === 'string' ? status.account.avatarUrl : '';
    let ok = false; try { const u = new URL(url); ok = u.protocol === 'https:' || u.protocol === 'http:'; } catch { ok = false; }
    if (!ok) { fallback(); return; }
    const img = document.createElement('img'); img.alt = ''; img.referrerPolicy = 'no-referrer'; img.decoding = 'async';
    img.addEventListener('error', fallback, { once: true });
    img.src = url;
    dom.avatar.appendChild(img);
  }

  function renderAccount(status) {
    renderAvatar(status);
    const acc = status && status.account && typeof status.account === 'object' ? status.account : {};
    dom.accountName.textContent = typeof acc.name === 'string' && acc.name ? acc.name : t('accountFallback');
    dom.accountId.textContent = acc.userId !== undefined && acc.userId !== null && acc.userId !== '' ? `@${String(acc.userId)}` : '';
    dom.accountMethod.textContent = t('methodOAuth');
    const exp = status && typeof status.tokenExpiresAt === 'string' ? new Date(status.tokenExpiresAt) : null;
    if (exp && !Number.isNaN(exp.getTime())) { dom.accountExpiry.textContent = t('expiresAt').replace('{time}', exp.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')); dom.accountExpiry.hidden = false; } else { dom.accountExpiry.textContent = ''; dom.accountExpiry.hidden = true; }
  }

  function renderStatus(status) {
    currentStatus = status && typeof status === 'object' ? status : {};
    statusLoaded = true;
    dom.loading.hidden = true; dom.loading.setAttribute('aria-busy', 'false');
    dom.retryWrap.hidden = true;
    const oauth = currentStatus.loggedIn === true && currentStatus.authMethod === 'oauth';
    if (oauth) {
      dom.tokenGate.hidden = true; dom.accountView.hidden = false; dom.loginView.hidden = true;
      renderAccount(currentStatus);
      updateButtons();
      return;
    }
    dom.accountView.hidden = true; dom.loginView.hidden = false;
    dom.tokenGate.hidden = true;
    const cookieOnly = currentStatus.loggedIn === true && currentStatus.authMethod === 'cookie';
    dom.cookieNote.hidden = !cookieOnly;
    if (cookieOnly) dom.cookieNote.textContent = t('cookieNote'); else dom.cookieNote.textContent = '';
    if (currentStatus.needsRelogin === true || currentStatus.error === 'pixiv_relogin_required') showErrorNotice(t('reloginNeeded'));
    updateButtons();
  }

  async function loadStatus({ fromToken = false } = {}) {
    if (!profileValid) return;
    if (!fromToken) { hideNotices(); dom.loading.hidden = false; dom.loading.setAttribute('aria-busy', 'true'); dom.tokenGate.hidden = true; }
    try {
      const st = await apiRequest('/api/sources/pixiv/auth/status');
      dom.tokenGate.hidden = true; dom.tokenError.hidden = true; dom.tokenInput.value = '';
      hideNotices();
      renderStatus(st);
    } catch (err) {
      dom.loading.hidden = true; dom.loading.setAttribute('aria-busy', 'false');
      if (err && err.code === 'unauthorized') { showTokenGate(); if (fromToken) { dom.tokenError.textContent = t('tokenInvalid'); dom.tokenError.hidden = false; } return; }
      showErrorNotice(safeMessage(err)); dom.retryWrap.hidden = false; dom.accountView.hidden = true; dom.loginView.hidden = true;
    }
  }

  async function startLogin() {
    if (busyAction || !profileValid) return;
    hideNotices(); hideCallbackError(); dom.restartBtn.hidden = true;
    setActionStatus(t('loginStarting')); setBusy('start');
    try {
      const res = await apiRequest('/api/sources/pixiv/auth/login/start', { method: 'POST', body: {} });
      if (!res || typeof res.loginUrl !== 'string' || typeof res.state !== 'string' || !res.loginUrl || !res.state) throw new ApiError('', 'pixiv_auth_failed', 0);
      let parsed; try { parsed = new URL(res.loginUrl); if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('bad protocol'); } catch { throw new ApiError('', 'pixiv_auth_failed', 0); }
      pendingState = res.state; pendingLoginUrl = res.loginUrl;
      dom.pendingLink.href = res.loginUrl; dom.pendingLink.textContent = t('openProviderLink');
      dom.pendingLogin.hidden = false;
      dom.restartBtn.hidden = false;
      setActionStatus(t('loginStarted'));
      // 用户点击触发；若被弹窗拦截，页面保留可点击链接（pendingLogin）。
      try { window.open(res.loginUrl, '_blank', 'noopener,noreferrer'); } catch { /* fallback link shown */ }
    } catch (err) {
      pendingState = null; pendingLoginUrl = null; dom.pendingLogin.hidden = true; dom.restartBtn.hidden = false;
      if (!err || err.code !== 'unauthorized') showCallbackError(safeMessage(err) + (/pixiv_login_expired|pixiv_login_state_invalid/.test(err && err.code || '') ? '' : ' ' + t('needRestart')));
    } finally { setBusy(''); updateButtons(); }
  }

  async function completeLogin() {
    if (busyAction || !pendingState) return;
    const codeOrUrl = dom.callbackInput.value.trim();
    if (!codeOrUrl) { updateButtons(); return; }
    hideCallbackError(); hideNotices(); setActionStatus(t('loggingIn')); setBusy('exchange');
    try {
      const st = await apiRequest('/api/sources/pixiv/auth/exchange', { method: 'POST', body: { state: pendingState, codeOrUrl } });
      resetFlow(); currentStatus = st && typeof st === 'object' ? st : {};
      if (currentStatus.loggedIn === true && currentStatus.authMethod === 'oauth') { hideNotices(); renderStatus(currentStatus); showSuccessNotice(t('loginSuccess')); setActionStatus(t('loginSuccess')); }
      else { renderStatus(currentStatus); showErrorNotice(t('loginIncomplete')); }
    } catch (err) {
      pendingState = null; pendingLoginUrl = null; dom.pendingLogin.hidden = true; dom.restartBtn.hidden = false;
      if (!err || err.code !== 'unauthorized') showCallbackError(safeMessage(err) + ' ' + t('needRestart'));
    } finally { setBusy(''); updateButtons(); }
  }

  async function logout() {
    if (busyAction || !profileValid) return;
    hideCallbackError(); hideNotices(); setBusy('logout');
    try {
      const st = await apiRequest('/api/sources/pixiv/auth/logout', { method: 'POST', body: {} });
      resetFlow(); renderStatus(st); showSuccessNotice(t('logoutSuccess'));
    } catch (err) {
      if (!err || err.code !== 'unauthorized') showErrorNotice(safeMessage(err));
    } finally { setBusy(''); updateButtons(); }
  }

  async function retryToken() {
    if (busyAction) return;
    const v = dom.tokenInput.value.trim();
    if (!v) { dom.tokenError.textContent = t('tokenRequired'); dom.tokenError.hidden = false; return; }
    dom.tokenError.hidden = true; nasToken = v; setBusy('token');
    try { await loadStatus({ fromToken: true }); }
    finally { setBusy(''); updateButtons(); }
  }

  async function copyPendingLink() {
    if (!pendingLoginUrl) return;
    try { await navigator.clipboard.writeText(pendingLoginUrl); setActionStatus(t('linkCopied')); }
    catch { setActionStatus(t('copyFailed')); }
  }

  function init() {
    applyLanguage();
    dom.profileName.textContent = profile.slice(0, 80);
    dom.callbackInput.addEventListener('input', () => { hideCallbackError(); updateButtons(); });
    dom.openBtn.addEventListener('click', () => { startLogin(); });
    dom.completeBtn.addEventListener('click', () => { completeLogin(); });
    dom.restartBtn.addEventListener('click', () => { resetFlow(); hideNotices(); startLogin(); });
    dom.logout.addEventListener('click', () => { logout(); });
    dom.copyBtn.addEventListener('click', () => { copyPendingLink(); });
    dom.retryStatus.addEventListener('click', () => { loadStatus(); });
    dom.tokenRetry.addEventListener('click', () => { retryToken(); });
    dom.tokenInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); retryToken(); } });
    if (!profileValid) {
      dom.loading.hidden = true;
      showErrorNotice(t('invalidProfile').replace('{profile}', profile.slice(0, 64)));
      updateButtons(); return;
    }
    updateButtons();
    loadStatus();
  }
  init();
})();
