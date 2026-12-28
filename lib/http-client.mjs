// 统一出站 HTTP 客户端（零 npm 依赖；仅 node:* 内置 http/https/tls/net）。
//
// 作用：Pixiv/Kemono 适配器的所有上游请求（API/详情/缩略图/头像/图片文件）经 requestUpstream -> httpRequest。
// 代理设置从 lib/network-settings.mjs 的全局配置读取（每次请求读取，WebUI 保存后立即生效；不追溯进行中的请求）。
// 支持：
//   - 直连（默认；或 enabled=false / noProxy 命中）
//   - HTTP 代理：HTTP 目标走 absolute-form GET；HTTPS 目标走 CONNECT 隧道 + 目标 TLS
//   - HTTPS 代理：先 TLS 到代理，再按 HTTP 代理方式工作（CONNECT 后可在隧道内再 TLS 到目标）
//   - SOCKS5 / socks5h：无认证或用户名/密码认证（RFC 1929）；域名目标一律交给代理解析（远程 DNS 优先）
//   - 代理 Basic 认证（Proxy-Authorization）来自 URL 内或单独字段；认证/密码绝不进日志/错误消息
// 不代理 WebUI 静态文件、本地 /api、本地库读写——只有来源适配器的出站请求调用本模块。
// 错误模型：
//   - 代理阶段失败抛 HttpError 502/504，error.code 为 proxy_unreachable / proxy_auth_failed / proxy_bad_response / proxy_timeout；
//     消息形如「无法连接代理服务器（请检查代理地址/端口/认证）：…」「代理认证失败（请检查代理用户名/密码）」。
//   - 直连或隧道建立后目标失败：抛轻量 transport 错误（kind=network|timeout），由适配器映射为原有
//     upstream_error/upstream_unreachable/upstream_timeout（Pixiv/Kemono 文案保持）。
//   - 响应体超过 maxBytes：HttpError 413 download_too_large（与原适配器映射一致）。
// 说明：响应体在 httpRequest 内完整缓冲并受 maxBytes + 总超时约束；不跟随重定向（返回 3xx 由适配器手动处理，
// 因此每次重定向请求都会重新读取代理设置/走同一代理解析）；不使用连接池（agent:false），请求结束销毁 socket。

import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import zlib from 'node:zlib';
import { HttpError } from './errors.mjs';
import { getProxyConfig } from './network-settings.mjs';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const TLS_ERROR_MAP = {
  ERR_TLS_CERT_ALTNAME_INVALID: '证书域名不匹配',
  DEPTH_ZERO_SELF_SIGNED_CERT: '自签名证书不受信任',
  SELF_SIGNED_CERT_IN_CHAIN: '证书链包含自签名证书',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书签发者不受信任',
  CERT_HAS_EXPIRED: '证书已过期',
};

class HeadersLite {
  constructor(raw) {
    /** @type {Record<string, string|string[]|undefined>} */
    this.raw = raw || {};
  }
  get(name) {
    const key = String(name || '').toLowerCase();
    const value = this.raw[key];
    if (value === undefined) return null;
    return Array.isArray(value) ? value.join(', ') : String(value);
  }
}

function isIP(host) {
  return net.isIP(String(host || '')) !== 0;
}

function formatHost(host) {
  const h = String(host || '');
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

function safeReason(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const map = {
    ECONNREFUSED: '连接被拒绝',
    ENOTFOUND: '域名解析失败',
    EAI_AGAIN: 'DNS 暂时不可用',
    ECONNRESET: '连接被重置',
    ETIMEDOUT: '连接超时',
    EHOSTUNREACH: '主机不可达',
    ENETUNREACH: '网络不可达',
    EPIPE: '连接已断开',
    ECONNABORTED: '连接中断',
    ECANCELED: '请求已取消',
    ERR_STREAM_PREMATURE_CLOSE: '连接提前关闭',
    ...TLS_ERROR_MAP,
  };
  if (code) return `${map[code] || '网络错误'}（${code}）`;
  if (err && err.name === 'AbortError') return '请求已取消';
  return '网络错误';
}

function proxyError(code, message) {
  return new HttpError(code === 'proxy_timeout' ? 504 : 502, code, message);
}

function transportError(kind, reason) {
  const err = new Error(reason || (kind === 'timeout' ? '请求超时' : '网络错误'));
  err.httpClient = true;
  err.kind = kind;
  err.reason = reason || err.message;
  return err;
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeProxy(settings) {
  if (!settings || settings.enabled !== true) return null;
  if (typeof settings.host !== 'string' || !settings.host || !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) return null;
  const scheme = settings.scheme === 'https' ? 'https' : settings.scheme === 'socks5' ? 'socks5' : 'http';
  return {
    scheme,
    host: settings.host,
    port: settings.port,
    username: typeof settings.username === 'string' ? settings.username : '',
    password: typeof settings.password === 'string' ? settings.password : '',
  };
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((x) => Number.parseInt(x, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv4InCidr(host, entry) {
  const [network, bitsText] = entry.split('/');
  const bits = Number.parseInt(bitsText, 10);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const h = ipv4ToInt(host);
  const n = ipv4ToInt(network);
  if (h === null || n === null) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (h & mask) === (n & mask);
}

/**
 * 判断目标是否命中 noProxy（逗号/空白分隔；支持 *、127.*、.example.com、example.com、IP、CIDR、host:port、<local>）。
 * 默认不隐式绕过 localhost/内网（保持可测试与显式控制）；环境变量 NO_PROXY 会作为 noProxy 载入。
 */
export function isNoProxyHost(host, port, noProxy) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || typeof noProxy !== 'string' || !noProxy.trim()) return false;
  const entries = noProxy.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (let rawEntry of entries) {
    if (!rawEntry) continue;
    rawEntry = rawEntry.replace(/^[a-z0-9+.-]+:\/\//, '');
    if (rawEntry === '*') return true;
    if (rawEntry === '<local>') { if (!h.includes('.')) return true; continue; }
    let entryHost = rawEntry;
    let entryPort = null;
    if (rawEntry.startsWith('[')) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(rawEntry);
      if (m) { entryHost = m[1]; entryPort = m[2] ? Number(m[2]) : null; }
    } else {
      const idx = rawEntry.lastIndexOf(':');
      if (idx > 0 && /^\d+$/.test(rawEntry.slice(idx + 1))) {
        entryHost = rawEntry.slice(0, idx);
        entryPort = Number(rawEntry.slice(idx + 1));
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    entryHost = entryHost.replace(/^\[|\]$/g, '');
    if (entryHost.includes('/')) {
      if (ipv4InCidr(h, entryHost)) return true;
      continue;
    }
    if (entryHost.includes('*')) {
      const rx = new RegExp(`^${entryHost.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
      if (rx.test(h)) return true;
      continue;
    }
    if (entryHost.startsWith('.')) {
      if (h === entryHost.slice(1) || h.endsWith(entryHost)) return true;
      continue;
    }
    if (h === entryHost || h.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

function basicAuthHeader(username, password) {
  if (!username && !password) return null;
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function attachDeadline(ctx, timeoutMs, isProxyPhase) {
  ctx.timer = setTimeout(() => {
    ctx.timedOut = true;
    ctx.destroyAll();
  }, Math.max(1, timeoutMs));
  return ctx.timer;
}

function makeContext(phase) {
  const sockets = new Set();
  return {
    phase,
    timedOut: false,
    sockets,
    timer: null,
    track(socket) {
      if (!socket) return;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => { /* 错误由对应 promise 的 listener 处理；这里防止未监听 error 崩溃 */ });
    },
    destroyAll() {
      for (const socket of sockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
    },
  };
}

function connectTcp(host, port, ctx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host, port });
    ctx.track(socket);
    socket.setNoDelay(true);
    const cleanup = () => { socket.removeListener('connect', onConnect); socket.removeListener('error', onError); socket.removeListener('close', onClose); };
    const onConnect = () => { if (settled) return; settled = true; cleanup(); resolve(socket); };
    const onError = (err) => { if (settled) return; settled = true; cleanup(); try { socket.destroy(); } catch { /* ignore */ } reject(err); };
    const onClose = () => { if (settled) return; settled = true; cleanup(); reject(Object.assign(new Error('socket closed'), { code: 'ECONNCLOSED' })); };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function wrapTls(socket, host, port, ctx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const options = {
      socket,
      host,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: true,
    };
    let tlsSocket;
    try { tlsSocket = tls.connect(options); } catch (err) { reject(err); return; }
    ctx.track(tlsSocket);
    const cleanup = () => { tlsSocket.removeListener('secureConnect', onSecure); tlsSocket.removeListener('error', onError); tlsSocket.removeListener('close', onClose); };
    const onSecure = () => { if (settled) return; settled = true; cleanup(); resolve(tlsSocket); };
    const onError = (err) => { if (settled) return; settled = true; cleanup(); try { tlsSocket.destroy(); } catch { /* ignore */ } reject(err); };
    const onClose = () => { if (settled) return; settled = true; cleanup(); reject(Object.assign(new Error('TLS connection closed'), { code: 'ECONNCLOSED' })); };
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);
    try { if (socket.isPaused()) socket.resume(); } catch { /* ignore */ }
  });
}

/** 在已建立的 socket 上读取到分隔符/定长字节；用于 CONNECT 与 SOCKS5 握手。 */
function createSocketReader(socket, ctx) {
  let buf = Buffer.alloc(0);
  let failure = null;
  let waiter = null;
  let detached = false;
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
  const onData = (chunk) => { buf = buf.length ? Buffer.concat([buf, chunk]) : chunk; wake(); };
  const onError = (err) => { if (!failure) failure = err; wake(); };
  const onClose = () => { if (!failure) failure = Object.assign(new Error('socket closed'), { code: 'ECONNCLOSED' }); wake(); };
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  async function waitMore() {
    if (failure) throw failure;
    await new Promise((resolve) => { waiter = resolve; });
    if (failure) throw failure;
  }
  return {
    async readExactly(n) {
      while (buf.length < n) await waitMore();
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    },
    async readUntil(delimiter, maxBytes) {
      while (true) {
        const idx = buf.indexOf(delimiter);
        if (idx >= 0) {
          const out = buf.subarray(0, idx + delimiter.length);
          buf = buf.subarray(idx + delimiter.length);
          return out;
        }
        if (buf.length > maxBytes) throw Object.assign(new Error('proxy response header too large'), { code: 'EPROXYHEADER' });
        await waitMore();
      }
    },
    /** 解除监听；若有多余字节放回 socket（socket 保持 paused，由后续 TLS/http 接管） */
    detach() {
      if (detached) return;
      detached = true;
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.pause();
      if (buf.length > 0) {
        socket.unshift(buf);
        buf = Buffer.alloc(0);
      }
    },
  };
}

function parseConnectResponse(headerBuffer) {
  const text = headerBuffer.toString('latin1');
  const lines = text.split('\r\n');
  const statusLine = lines[0] || '';
  const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(statusLine);
  if (!m) throw proxyError('proxy_bad_response', '代理服务器返回了无法识别的 CONNECT 响应');
  return Number.parseInt(m[1], 10);
}

async function connectViaHttpProxy(proxy, targetHost, targetPort, ctx) {
  let socket = await connectTcp(proxy.host, proxy.port, ctx);
  if (proxy.scheme === 'https') {
    try {
      socket = await wrapTls(socket, proxy.host, proxy.port, ctx);
    } catch (err) {
      if (ctx.timedOut) throw err; // 交给外层按代理阶段超时映射为 proxy_timeout
      if (err instanceof HttpError) throw err;
      throw proxyError('proxy_unreachable', `无法连接代理服务器（代理 HTTPS TLS 握手失败：${safeReason(err)}）`);
    }
  }
  const auth = basicAuthHeader(proxy.username, proxy.password);
  const authority = `${formatHost(targetHost)}:${targetPort}`;
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: keep-alive',
  ];
  if (auth) lines.push(`Proxy-Authorization: ${auth}`);
  lines.push('', '');
  const reader = createSocketReader(socket, ctx);
  try {
    socket.write(lines.join('\r\n'));
    const header = await reader.readUntil(Buffer.from('\r\n\r\n'), 32 * 1024);
    const status = parseConnectResponse(header);
    if (status === 407) throw proxyError('proxy_auth_failed', '代理认证失败（请检查代理用户名/密码）');
    if (status < 200 || status >= 300) {
      const msg = status === 403 ? `代理服务器拒绝建立隧道（HTTP ${status}）` : `代理服务器无法连接目标站点（HTTP ${status}）`;
      throw proxyError('proxy_bad_response', msg);
    }
    reader.detach();
    return socket;
  } catch (err) {
    try { socket.destroy(); } catch { /* ignore */ }
    if (err instanceof HttpError) throw err;
    throw err;
  }
}

function socksReplyMessage(rep) {
  switch (rep) {
    case 0x01: return '代理服务器返回 SOCKS5 通用失败';
    case 0x02: return '代理服务器规则不允许连接目标站点';
    case 0x03: return '代理服务器报告网络不可达';
    case 0x04: return '代理服务器报告主机不可达';
    case 0x05: return '代理服务器报告目标连接被拒绝';
    case 0x06: return '代理服务器报告 TTL 过期';
    case 0x07: return '代理服务器不支持 CONNECT 命令';
    case 0x08: return '代理服务器不支持目标地址类型';
    default: return `代理服务器返回 SOCKS5 错误（代码 ${rep}）`;
  }
}

async function connectViaSocks5(proxy, targetHost, targetPort, ctx) {
  let socket = null;
  let readerObj = null;
  try {
    socket = await connectTcp(proxy.host, proxy.port, ctx);
    readerObj = createSocketReader(socket, ctx);
    const hasAuth = Boolean(proxy.username || proxy.password);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);
    const choice = await readerObj.readExactly(2);
    if (choice[0] !== 0x05) throw proxyError('proxy_bad_response', '代理服务器返回了无效的 SOCKS5 握手版本');
    const method = choice[1];
    if (method === 0xff) throw proxyError('proxy_auth_failed', '代理认证失败（代理服务器不接受提供的 SOCKS5 认证方式）');
    if (method === 0x02) {
      if (!hasAuth) throw proxyError('proxy_auth_failed', '代理认证失败（代理服务器要求 SOCKS5 用户名/密码）');
      const uname = Buffer.from(proxy.username || '', 'utf8');
      const passwd = Buffer.from(proxy.password || '', 'utf8');
      if (uname.length > 255 || passwd.length > 255) throw proxyError('proxy_bad_response', 'SOCKS5 代理用户名或密码过长');
      const authReq = Buffer.concat([Buffer.from([0x01, uname.length]), uname, Buffer.from([passwd.length]), passwd]);
      socket.write(authReq);
      const authResp = await readerObj.readExactly(2);
      if (authResp[0] !== 0x01 || authResp[1] !== 0x00) throw proxyError('proxy_auth_failed', '代理认证失败（请检查代理用户名/密码）');
    } else if (method !== 0x00) {
      throw proxyError('proxy_bad_response', `代理服务器选择了不支持的 SOCKS5 认证方式（${method}）`);
    }
    const host = String(targetHost).replace(/^\[|\]$/g, '');
    let addr;
    let atyp;
    if (net.isIPv4(host)) {
      atyp = 0x01;
      addr = Buffer.from(host.split('.').map((x) => Number.parseInt(x, 10)));
    } else if (net.isIPv6(host)) {
      atyp = 0x04;
      const full = host;
      // 用 Node 的 net 解析为完整字节：通过 URL 的 hostname 不含压缩展开；使用 socket 连接的底层方式：
      // 简单实现：利用 net.isIPv6 与逐段展开（支持 :: 压缩）。
      const expand = (ip) => {
        const sides = ip.split('::');
        const left = sides[0] ? sides[0].split(':') : [];
        const right = sides.length > 1 && sides[1] ? sides[1].split(':') : [];
        const missing = 8 - left.length - right.length;
        const groups = [...left, ...Array(missing).fill('0'), ...right];
        const out = [];
        for (const g of groups) {
          const n = Number.parseInt(g || '0', 16);
          out.push((n >> 8) & 0xff, n & 0xff);
        }
        return Buffer.from(out);
      };
      addr = expand(full);
      if (addr.length !== 16) throw proxyError('proxy_bad_response', 'SOCKS5 目标 IPv6 地址格式无效');
    } else {
      // 域名目标：域名交给代理远程解析（socks5h 语义）
      const nameBuf = Buffer.from(host, 'utf8');
      if (nameBuf.length < 1 || nameBuf.length > 255) throw proxyError('proxy_bad_response', 'SOCKS5 目标域名过长');
      atyp = 0x03;
      addr = Buffer.concat([Buffer.from([nameBuf.length]), nameBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, portBuf]));
    const replyHead = await readerObj.readExactly(4);
    if (replyHead[0] !== 0x05) throw proxyError('proxy_bad_response', '代理服务器返回了无效的 SOCKS5 响应');
    if (replyHead[1] !== 0x00) throw proxyError('proxy_bad_response', `代理服务器无法连接目标站点：${socksReplyMessage(replyHead[1])}`);
    const replyAtyp = replyHead[3];
    let replyAddrLen;
    if (replyAtyp === 0x01) replyAddrLen = 4;
    else if (replyAtyp === 0x04) replyAddrLen = 16;
    else if (replyAtyp === 0x03) {
      const lenByte = await readerObj.readExactly(1);
      replyAddrLen = lenByte[0];
    } else throw proxyError('proxy_bad_response', '代理服务器返回了无效的 SOCKS5 地址类型');
    await readerObj.readExactly(replyAddrLen + 2); // BND.ADDR + BND.PORT
    readerObj.detach();
    return socket;
  } catch (err) {
    try { if (socket) socket.destroy(); } catch { /* ignore */ }
    if (readerObj) { try { readerObj.detach(); } catch { /* ignore */ } }
    if (err instanceof HttpError) throw err;
    throw err;
  }
}

/** 建立到 targetHost:targetPort 的隧道（HTTP/HTTPS 代理用 CONNECT；SOCKS5 用握手）。返回已连接的 socket。 */
async function openTunnel(proxy, targetHost, targetPort, ctx) {
  if (!proxy) throw new Error('openTunnel 需要代理');
  if (proxy.scheme === 'socks5') return connectViaSocks5(proxy, targetHost, targetPort, ctx);
  return connectViaHttpProxy(proxy, targetHost, targetPort, ctx);
}

function targetRequestOverSocket(targetUrl, socket, headers, ctx, method = 'GET') {
  const targetHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80);
  // 注意：http.request 的 agent:false + createConnection 选项仍会先解析 host（对经代理解析的域名会 ENOTFOUND）。
  // 这里用自定义 Agent 直接交出已建立的隧道/TLS socket，避免本地 DNS 解析（socks5h/远程 DNS 语义）。
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => socket;
  const req = http.request({
    host: targetHost,
    port: targetPort,
    method,
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers: { ...headers, Host: targetUrl.host },
    agent,
  });
  // 隧道 reader.detach() 后 socket 处于 paused；http.request 监听已挂好，恢复流动以读取响应
  if (socket.isPaused && socket.isPaused()) {
    try { socket.resume(); } catch { /* ignore */ }
  }
  return req;
}

function requestTargetDirect(targetUrl, headers, ctx, method = 'GET') {
  const mod = targetUrl.protocol === 'https:' ? https : http;
  const req = mod.request(targetUrl, {
    method,
    headers,
    agent: false,
  });
  req.on('socket', (socket) => {
    ctx.track(socket);
    if (targetUrl.protocol === 'http:') {
      if (socket.connecting) socket.once('connect', () => { if (ctx.phase === 'proxy') ctx.phase = 'upstream'; });
      else ctx.phase = 'upstream';
    } else {
      const onReady = () => { if (ctx.phase === 'proxy') ctx.phase = 'upstream'; };
      socket.once('secureConnect', onReady);
      if (socket.authorized || socket.encrypted) onReady();
    }
  });
  if (targetUrl.protocol === 'http:') ctx.phase = 'upstream';
  return req;
}

function requestAbsoluteViaProxy(proxy, targetUrl, headers, ctx, method = 'GET') {
  const mod = proxy.scheme === 'https' ? https : http;
  const auth = basicAuthHeader(proxy.username, proxy.password);
  const proxyHeaders = {
    ...headers,
    Host: targetUrl.host,
    ...(auth ? { 'Proxy-Authorization': auth } : {}),
  };
  const options = {
    host: proxy.host,
    port: proxy.port,
    method,
    path: targetUrl.href,
    headers: proxyHeaders,
    agent: false,
  };
  if (proxy.scheme === 'https') {
    options.servername = isIP(proxy.host) ? undefined : proxy.host;
    options.rejectUnauthorized = true;
  }
  const req = mod.request(options);
  req.on('socket', (socket) => {
    ctx.track(socket);
    const readyEvent = proxy.scheme === 'https' ? 'secureConnect' : 'connect';
    const onReady = () => { if (ctx.phase === 'proxy') ctx.phase = 'upstream'; };
    if (proxy.scheme === 'https') {
      if (socket.encrypted) onReady();
      else socket.once('secureConnect', onReady);
    } else if (socket.connecting) {
      socket.once('connect', onReady);
    } else onReady();
  });
  return req;
}

function performHttpRequest(req, ctx, maxBytes, onProgress, body = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (settled) return; settled = true; fn(value); };
    req.on('response', (res) => {
      const chunks = [];
      let total = 0;
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try { req.destroy(); } catch { /* ignore */ }
        try { res.destroy(); } catch { /* ignore */ }
        done(reject, new HttpError(413, 'download_too_large', `上游响应超过上限 ${maxBytes} 字节`));
        return;
      }
      res.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          try { req.destroy(); } catch { /* ignore */ }
          try { res.destroy(); } catch { /* ignore */ }
          done(reject, new HttpError(413, 'download_too_large', `上游响应超过上限 ${maxBytes} 字节`));
          return;
        }
        chunks.push(Buffer.from(chunk));
        // R58：可选下载进度回调（用于图包 archive_download 字节进度）；回调异常不影响下载
        if (typeof onProgress === 'function') {
          try { onProgress({ receivedBytes: total, totalBytes: Number.isFinite(declared) && declared >= 0 ? declared : null }); } catch { /* ignore */ }
        }
      });
      res.on('end', () => {
        done(resolve, {
          status: res.statusCode,
          headers: new HeadersLite(res.headers),
          buffer: Buffer.concat(chunks),
          contentType: String(res.headers['content-type'] || ''),
        });
      });
      res.on('error', (err) => done(reject, err));
      res.on('aborted', () => done(reject, Object.assign(new Error('response aborted'), { code: 'ECONNRESET' })));
      // R60：响应在未收到 end 前被销毁/关闭也必须 settle 一次，绝不留下悬挂/未观察 promise
      res.on('close', () => { if (!settled) done(reject, Object.assign(new Error('response closed before complete'), { code: 'ECONNRESET' })); });
    });
    req.on('error', (err) => done(reject, err));
    req.on('timeout', () => done(reject, Object.assign(new Error('request timeout'), { code: 'ETIMEDOUT' })));
    req.end(body || undefined);
  });
}

function headersWithDefaults(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  const hasAcceptEncoding = Object.keys(out).some((k) => k.toLowerCase() === 'accept-encoding');
  if (!hasAcceptEncoding) out['Accept-Encoding'] = 'identity';
  return out;
}

/**
 * 解压上游响应体（gzip / deflate / br；兼容链式 Content-Encoding）。带解压输出大小上限。
 * - 无效压缩/不支持的编码 → HttpError(502, upstream_bad_response)（适配器不会把它误报成代理/Cloudflare 错误）
 * - 解压后超过 maxBytes → HttpError(413, download_too_large)
 * 真实 Kemono 的 /profile 会返回 Content-Encoding: gzip 且 Content-Type: text/css。
 */
function decodeContentEncoding(buffer, encodingHeader, maxBytes) {
  const encodings = String(encodingHeader || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  let out = buffer;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i];
    if (enc === 'identity' || enc === '') continue;
    try {
      if (enc === 'gzip' || enc === 'x-gzip') {
        out = zlib.gunzipSync(out, { maxOutputLength: maxBytes });
      } else if (enc === 'deflate') {
        try {
          out = zlib.inflateSync(out, { maxOutputLength: maxBytes });
        } catch (err) {
          if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|too large/i.test(String(err.message || '')))) throw err;
          out = zlib.inflateRawSync(out, { maxOutputLength: maxBytes });
        }
      } else if (enc === 'br') {
        out = zlib.brotliDecompressSync(out, { maxOutputLength: maxBytes });
      } else if (enc === 'zstd') {
        // Node 22+ 可能无 zstd；明确报不支持而非静默返回压缩字节
        throw new HttpError(502, 'upstream_bad_response', `上游返回不支持的 Content-Encoding：${enc}`);
      } else {
        throw new HttpError(502, 'upstream_bad_response', `上游返回不支持的 Content-Encoding：${enc}`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|too large|Cannot create a Buffer larger/i.test(String(err.message || '')))) {
        throw new HttpError(413, 'download_too_large', `解压后的上游响应超过上限 ${maxBytes} 字节`);
      }
      throw new HttpError(502, 'upstream_bad_response', `上游响应解压失败（Content-Encoding: ${enc}）`);
    }
  }
  return out;
}

function parseTargetUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch { throw new HttpError(400, 'invalid_url', '上游 URL 不合法'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'invalid_url', '上游 URL 只支持 http/https');
  return url;
}

/**
 * 发起一次上游 GET 请求（自动按全局代理设置走代理或直连）。不跟随重定向。
 * @param {string} rawUrl
 * @param {{headers?:Record<string,string>, timeoutMs?:number, maxBytes?:number, onProgress?:(p:{receivedBytes:number,totalBytes:number|null})=>void, signal?:AbortSignal}} [options]
 * @returns {Promise<{status:number, headers:{get:(name:string)=>string|null}, buffer:Buffer, contentType:string}>}
 */
export async function httpRequest(rawUrl, options = {}) {
  const url = parseTargetUrl(rawUrl);
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 60 * 60 * 1000); // R58：图包下载慢，最长 60 分钟（单请求整体超时）
  const maxBytes = clampInt(options.maxBytes, DEFAULT_MAX_BYTES, 1, 1024 * 1024 * 1024);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const signal = options.signal && typeof options.signal === 'object' ? options.signal : null;
  const method = typeof options.method === 'string' && options.method.trim() ? options.method.trim().toUpperCase() : 'GET';
  const body = options.body === undefined || options.body === null ? null : (Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), 'utf8'));
  const headers = headersWithDefaults(options.headers);
  if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) headers['Content-Length'] = String(body.length);
  const settings = getProxyConfig();
  const proxy = normalizeProxy(settings);
  const targetHost = url.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const useProxy = Boolean(proxy) && !isNoProxyHost(targetHost, targetPort, settings.noProxy);
  const ctx = makeContext(useProxy ? 'proxy' : 'upstream');
  attachDeadline(ctx, timeoutMs, useProxy);
  let abortListener = null;
  let req = null;
  let bufferedPromise = null;
  try {
    if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
    // R60：signal listener 在任何 await（openTunnel/wrapTls）之前注册；abort 时销毁当前 req 及全部已跟踪 socket（含隧道/TLS）
    if (signal) {
      abortListener = () => {
        try { req?.destroy(); } catch { /* ignore */ }
        try { ctx.destroyAll(); } catch { /* ignore */ }
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }
    if (!useProxy) {
      req = requestTargetDirect(url, headers, ctx, method);
      bufferedPromise = performHttpRequest(req, ctx, maxBytes, onProgress, body);
    } else if (url.protocol === 'http:' && proxy.scheme !== 'socks5') {
      // HTTP 目标经 HTTP/HTTPS 代理：标准 absolute-form GET（代理直接请求目标，认证走 Proxy-Authorization）
      req = requestAbsoluteViaProxy(proxy, url, headers, ctx, method);
      bufferedPromise = performHttpRequest(req, ctx, maxBytes, onProgress, body);
    } else {
      // HTTPS 目标，或 SOCKS5 的任意目标：CONNECT/SOCKS5 隧道 →（HTTPS 时）目标 TLS → 在隧道上发 HTTP 请求
      const tunnel = await openTunnel(proxy, targetHost, targetPort, ctx);
      // R60：openTunnel await 期间若 signal 已 abort，不创建 req/不泄漏 promise；销毁隧道并抛 499
      if (signal?.aborted) { try { tunnel.destroy(); } catch { /* ignore */ } throw new HttpError(499, 'job_canceled', '任务已取消'); }
      ctx.phase = 'upstream';
      let socket = tunnel;
      if (url.protocol === 'https:') {
        // 目标 TLS 使用目标 host 验证证书（HTTP(S) 代理隧道/SOCKS 内均适用）；socket paused 状态由 tls.connect 接管
        try {
          socket = await wrapTls(tunnel, targetHost, targetPort, ctx);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw err;
        }
        // R60：wrapTls await 期间若 signal 已 abort，销毁 TLS socket 并抛 499，不创建未观察的 bufferedPromise
        if (signal?.aborted) { try { socket.destroy(); } catch { /* ignore */ } throw new HttpError(499, 'job_canceled', '任务已取消'); }
      }
      req = targetRequestOverSocket(url, socket, headers, ctx, method);
      bufferedPromise = performHttpRequest(req, ctx, maxBytes, onProgress, body);
    }
    // R60：bufferedPromise 一旦创建即挂 catch（观察标记，防任何早退路径产生 unhandledRejection）；真正结果仍由下方 await 取用
    if (bufferedPromise) bufferedPromise.catch(() => {});
    if (signal?.aborted) {
      // 创建 req 后才发现已取消：安全销毁并等 bufferedPromise 被观察的拒绝落定（catch 已挂），再抛 499
      try { req?.destroy(); } catch { /* ignore */ }
      try { ctx.destroyAll(); } catch { /* ignore */ }
      throw new HttpError(499, 'job_canceled', '任务已取消');
    }
    if (!bufferedPromise) throw new Error('httpRequest 内部错误：未创建请求');
    const result = await bufferedPromise;
    // HTTP 代理 absolute-form 的认证失败会以 407 返回；转为明确的代理认证错误
    if (useProxy && proxy.scheme !== 'socks5' && url.protocol === 'http:' && result.status === 407) {
      throw proxyError('proxy_auth_failed', '代理认证失败（请检查代理用户名/密码）');
    }
    // 解压上游响应（真实 Kemono /profile 即使请求带 Accept-Encoding: identity 仍可能返回 gzip）
    const contentEncoding = result.headers.get('content-encoding');
    if (result.buffer && result.buffer.length > 0 && contentEncoding && contentEncoding.trim().toLowerCase() !== 'identity') {
      result.buffer = decodeContentEncoding(result.buffer, contentEncoding, maxBytes);
    }
    return result;
  } catch (err) {
    if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
    if (err instanceof HttpError) throw err;
    if (ctx.timedOut) {
      if (useProxy && ctx.phase === 'proxy') throw proxyError('proxy_timeout', `连接代理服务器超时（${timeoutMs}ms）`);
      throw transportError('timeout', `请求超时（${timeoutMs}ms）`);
    }
    if (err && err.code === 'ETIMEDOUT') {
      if (useProxy && ctx.phase === 'proxy') throw proxyError('proxy_timeout', `连接代理服务器超时（${safeReason(err)}）`);
      throw transportError('timeout', `请求超时（${safeReason(err)}）`);
    }
    if (useProxy && ctx.phase === 'proxy') {
      throw proxyError('proxy_unreachable', `无法连接代理服务器（请检查代理地址/端口/认证）：${safeReason(err)}`);
    }
    throw transportError('network', `连接上游失败：${safeReason(err)}`);
  } finally {
    if (abortListener) { try { signal.removeEventListener('abort', abortListener); } catch { /* ignore */ } }
    if (ctx.timer) clearTimeout(ctx.timer);
    ctx.destroyAll();
  }
}
/**
 * 代理连通性测试：经代理 CONNECT（或 SOCKS5 握手）到 targetHost:targetPort；若端口为 443 再做目标 TLS 握手。
 * 不发送 HTTP 请求、不读取上游内容；默认目标由调用方传入（API 默认 www.kemono.cr:443）。
 * @param {any} config 内部配置（含 password；不对外返回）
 * @param {string} targetHost
 * @param {number} targetPort
 * @param {{timeoutMs?:number}} [options]
 */
export async function testProxyConnection(config, targetHost, targetPort, options = {}) {
  const timeoutMs = clampInt(options.timeoutMs, 9000, 100, 60000);
  const started = Date.now();
  const proxy = normalizeProxy(config);
  if (!proxy) return { ok: false, viaProxy: false, ms: 0, errorCode: 'proxy_disabled', error: '未启用代理' };
  const ctx = makeContext('proxy');
  attachDeadline(ctx, timeoutMs, true);
  try {
    const tunnel = await openTunnel(proxy, targetHost, targetPort, ctx);
    ctx.phase = 'upstream';
    if (targetPort === 443) {
      const tlsSocket = await wrapTls(tunnel, targetHost, targetPort, ctx);
      try { tlsSocket.destroy(); } catch { /* ignore */ }
    } else {
      try { tunnel.destroy(); } catch { /* ignore */ }
    }
    return { ok: true, viaProxy: true, ms: Date.now() - started };
  } catch (err) {
    let errorCode = 'proxy_unreachable';
    let error = '无法连接代理服务器（请检查代理地址/端口/认证）';
    if (err instanceof HttpError) {
      errorCode = err.code;
      error = err.message;
    } else if (ctx.timedOut) {
      if (ctx.phase === 'proxy') { errorCode = 'proxy_timeout'; error = `连接代理服务器超时（${timeoutMs}ms）`; }
      else { errorCode = 'upstream_timeout'; error = `经代理连接目标站点超时（${timeoutMs}ms）`; }
    } else if (ctx.phase === 'proxy') {
      errorCode = 'proxy_unreachable';
      error = `无法连接代理服务器（请检查代理地址/端口/认证）：${safeReason(err)}`;
    } else {
      errorCode = 'upstream_unreachable';
      error = `经代理连接目标站点失败：${safeReason(err)}`;
    }
    return { ok: false, viaProxy: true, ms: Date.now() - started, errorCode, error };
  } finally {
    if (ctx.timer) clearTimeout(ctx.timer);
    ctx.destroyAll();
  }
}

/** R61.9：为流式请求打开底层请求对象（复用代理/隧道/TLS 逻辑，不缓冲响应体）。调用方在返回后立即挂 response 监听并 req.end()。 */
async function openUpstreamRequest(rawUrl, headers, method, ctx, signal) {
  const url = parseTargetUrl(rawUrl);
  const settings = getProxyConfig();
  const proxy = normalizeProxy(settings);
  const targetHost = url.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const useProxy = Boolean(proxy) && !isNoProxyHost(targetHost, targetPort, settings.noProxy);
  ctx.phase = useProxy ? 'proxy' : 'upstream';
  let req = null;
  try {
    if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
    if (!useProxy) {
      req = requestTargetDirect(url, headers, ctx, method);
    } else if (url.protocol === 'http:' && proxy.scheme !== 'socks5') {
      req = requestAbsoluteViaProxy(proxy, url, headers, ctx, method);
    } else {
      const tunnel = await openTunnel(proxy, targetHost, targetPort, ctx);
      if (signal?.aborted) { try { tunnel.destroy(); } catch { /* ignore */ } throw new HttpError(499, 'job_canceled', '任务已取消'); }
      ctx.phase = 'upstream';
      let socket = tunnel;
      if (url.protocol === 'https:') {
        socket = await wrapTls(tunnel, targetHost, targetPort, ctx);
        if (signal?.aborted) { try { socket.destroy(); } catch { /* ignore */ } throw new HttpError(499, 'job_canceled', '任务已取消'); }
      }
      req = targetRequestOverSocket(url, socket, headers, ctx, method);
    }
    if (signal?.aborted) {
      try { req.destroy(); } catch { /* ignore */ }
      try { ctx.destroyAll(); } catch { /* ignore */ }
      throw new HttpError(499, 'job_canceled', '任务已取消');
    }
    return { req, url, useProxy, proxy };
  } catch (err) {
    if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
    if (err instanceof HttpError) throw err;
    if (ctx.timedOut) {
      if (useProxy && ctx.phase === 'proxy') throw proxyError('proxy_timeout', '连接代理服务器超时');
      throw transportError('timeout', '请求超时');
    }
    if (useProxy && ctx.phase === 'proxy') {
      throw proxyError('proxy_unreachable', `无法连接代理服务器（请检查代理地址/端口/认证）：${safeReason(err)}`);
    }
    throw transportError('network', `连接上游失败：${safeReason(err)}`);
  }
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new HttpError(499, 'job_canceled', '任务已取消')); return; }
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    };
    const onAbort = () => { cleanup(); reject(new HttpError(499, 'job_canceled', '任务已取消')); };
    timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function writeAllAt(fd, chunk, position) {
  let off = 0;
  while (off < chunk.length) {
    const { bytesWritten } = await fd.write(chunk, off, chunk.length - off, position + off);
    if (!bytesWritten) throw new Error('写入临时文件失败（0 字节）');
    off += bytesWritten;
  }
}

const DOWNLOAD_RETRYABLE_CODES = new Set(['upstream_timeout', 'upstream_error', 'rate_limited', 'proxy_timeout']);

/**
 * R61.9：流式下载上游文件到磁盘（无整包 Buffer）。支持作业内断点续传：
 * - 临时文件已有 N 字节 → 请求 Range: bytes=N-；校验 206 Content-Range 起点/结束/总长，增量写入；
 * - 服务器忽略 Range 返回 200 / 416 / 起点不一致 → 清空临时文件安全重下；
 * - 断流/网络超时/5xx/429 自动重试并续传（最多 maxAttempts 次）；401/403/410/404 按 HttpError 授权/状态码立即上抛（由调用方刷新 deferred 链接，传同一 filePath 继续续传）；
 * - Content-Length 或 Content-Range 总长 > maxBytes → 读体前 413 download_too_large；流式累计 > maxBytes → 立即销毁并 413；
 * - 写入 ENOSPC → HttpError(507, disk_full)；signal 取消 → HttpError(499, job_canceled)；
 * - options.onMetadata({status,start,existingBytes,totalBytes}) 可在读体前做磁盘预检（抛错会中止本次响应）；onProgress({receivedBytes,totalBytes}) 报已落盘字节。
 * @param {string} rawUrl
 * @param {{filePath:string,maxBytes?:number,timeoutMs?:number,signal?:AbortSignal,headers?:Record<string,string>,getHeaders?:(url:string)=>Record<string,string>,maxAttempts?:number,retryDelayMs?:number,onProgress?:(p:{receivedBytes:number,totalBytes:number|null})=>void,onMetadata?:(p:{status:number,start:number,existingBytes:number,totalBytes:number|null})=>any,validateRedirect?:(nextUrl:string,currentUrl:string)=>boolean}} options
 */
export async function downloadToFile(rawUrl, options = {}) {
  const destPath = typeof options.filePath === 'string' ? options.filePath : '';
  if (!destPath) throw new TypeError('downloadToFile 需要 filePath');
  const maxBytes = clampInt(options.maxBytes, DEFAULT_MAX_BYTES, 1, 8 * 1024 * 1024 * 1024);
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 6 * 60 * 60 * 1000);
  const maxAttempts = Math.min(50, Math.max(1, Number.parseInt(String(options.maxAttempts ?? 6), 10) || 6));
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 150) || 0);
  const signal = options.signal && typeof options.signal === 'object' ? options.signal : null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  let currentUrl = parseTargetUrl(rawUrl).href;
  let redirects = 0;
  let resumedBytes = 0;
  let lastErr = null;
  const startedAt = Date.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
    const remainingBudget = timeoutMs - (Date.now() - startedAt);
    if (remainingBudget <= 0) throw lastErr || transportError('timeout', `下载超时（${timeoutMs}ms）`);
    let existing = 0;
    try { existing = (await fsp.stat(destPath)).size; } catch { existing = 0; }
    if (existing < 0 || !Number.isFinite(existing)) existing = 0;
    if (existing > maxBytes) throw new HttpError(413, 'download_too_large', `上游响应超过上限 ${maxBytes} 字节`);
    const ctx = makeContext('upstream');
    attachDeadline(ctx, remainingBudget, false);
    let abortListener = null;
    let req = null;
    let res = null;
    let fd = null;
    let opened = null;
    try {
      if (signal) {
        abortListener = () => {
          try { res?.destroy(); } catch { /* ignore */ }
          try { req?.destroy(); } catch { /* ignore */ }
          try { ctx.destroyAll(); } catch { /* ignore */ }
        };
        signal.addEventListener('abort', abortListener, { once: true });
      }
      const baseHeaders = typeof options.getHeaders === 'function' ? (options.getHeaders(currentUrl) || {}) : (options.headers || {});
      const headers = headersWithDefaults(baseHeaders);
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'range') delete headers[k];
      if (existing > 0) headers.Range = `bytes=${existing}-`;
      opened = await openUpstreamRequest(currentUrl, headers, 'GET', ctx, signal);
      req = opened.req;
      const response = await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => { if (settled) return; settled = true; reject(err); };
        req.once('response', (r) => {
          if (settled) { try { r.destroy(); } catch { /* ignore */ } return; }
          settled = true;
          req.on('error', () => { /* 响应阶段错误由 res/for-await 处理，防止未监听 error 崩溃 */ });
          resolve(r);
        });
        req.once('error', fail);
        req.end();
      });
      res = response;
      // 响应阶段错误由 for-await 观察；额外挂一个空监听，防止在读体前销毁 res 时 'error' 事件无人监听导致进程崩溃
      res.on('error', () => { /* handled by for-await / catch */ });
      const status = res.statusCode;
      const abortResponse = () => {
        try { res?.destroy(); } catch { /* ignore */ }
        try { req?.destroy(); } catch { /* ignore */ }
      };
      if ([301, 302, 303, 307, 308].includes(status)) {
        redirects += 1;
        if (redirects > 5) throw new HttpError(502, 'upstream_bad_response', '上游重定向次数过多');
        const location = res.headers.location;
        abortResponse();
        if (!location) throw new HttpError(502, 'upstream_bad_response', '上游返回了无效重定向');
        let next;
        try { next = new URL(String(location), opened.url.href); } catch { throw new HttpError(502, 'upstream_bad_response', '上游重定向地址无效'); }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new HttpError(502, 'upstream_bad_response', '上游重定向协议不受支持');
        if (typeof options.validateRedirect === 'function' && !options.validateRedirect(next.href, currentUrl)) throw new HttpError(502, 'upstream_bad_response', '上游返回了不受信任的跨站重定向');
        currentUrl = next.href;
        attempt -= 1;
        continue;
      }
      if (status === 401 || status === 403) { abortResponse(); throw new HttpError(502, 'upstream_forbidden', `上游文件主机拒绝访问（HTTP ${status}）`); }
      if (status === 410) { abortResponse(); throw new HttpError(502, 'upstream_gone', '上游资源已下线（HTTP 410）'); }
      if (status === 404) { abortResponse(); throw new HttpError(404, 'upstream_not_found', '上游资源不存在（HTTP 404）'); }
      if (status === 429 || status >= 500) {
        abortResponse();
        throw new HttpError(status === 429 ? 429 : 502, status === 429 ? 'rate_limited' : 'upstream_error', `上游返回 HTTP ${status}`);
      }
      if (status === 416) {
        abortResponse();
        await fsp.rm(destPath, { force: true }).catch(() => {});
        throw transportError('network', `Range 不可满足（已下载 ${existing} 字节），从头重下`);
      }
      if (status !== 200 && status !== 206) { abortResponse(); throw new HttpError(502, 'upstream_error', `上游返回意外状态 HTTP ${status}`); }
      const declared = Number(res.headers['content-length']);
      const hasDeclared = Number.isFinite(declared) && declared >= 0;
      let expectedTotal = null;
      let expectedEnd = null;
      let start = 0;
      if (status === 206) {
        const cr = String(res.headers['content-range'] || '').trim();
        const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr);
        if (!m) { abortResponse(); throw new HttpError(502, 'upstream_bad_response', '上游 Content-Range 无效'); }
        start = Number(m[1]);
        const end = Number(m[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) { abortResponse(); throw new HttpError(502, 'upstream_bad_response', '上游 Content-Range 无效'); }
        if (start !== existing) {
          abortResponse();
          await fsp.rm(destPath, { force: true }).catch(() => {});
          throw transportError('network', `Content-Range 起点 ${start} 与已下载字节 ${existing} 不一致，已从头重下`);
        }
        expectedEnd = end;
        if (m[3] !== '*') {
          expectedTotal = Number(m[3]);
          if (!Number.isSafeInteger(expectedTotal) || expectedTotal <= end) { abortResponse(); throw new HttpError(502, 'upstream_bad_response', '上游 Content-Range 总长无效'); }
        }
        const thisExpected = end - start + 1;
        if (hasDeclared && declared !== thisExpected) { abortResponse(); throw new HttpError(502, 'upstream_bad_response', '上游 Content-Length 与 Content-Range 不一致'); }
        if (expectedTotal !== null && expectedTotal > maxBytes) {
          abortResponse();
          throw new HttpError(413, 'download_too_large', `上游响应总长 ${expectedTotal} 超过上限 ${maxBytes} 字节`);
        }
        if (expectedTotal === null && hasDeclared && start + declared > maxBytes) {
          abortResponse();
          throw new HttpError(413, 'download_too_large', `上游响应超过上限 ${maxBytes} 字节`);
        }
      } else {
        if (existing > 0) {
          // 服务器忽略 Range 返回 200：安全重下（后续以 'w' 截断）
          existing = 0;
          start = 0;
        }
        if (hasDeclared && declared > maxBytes) {
          abortResponse();
          throw new HttpError(413, 'download_too_large', `上游响应 Content-Length ${declared} 超过上限 ${maxBytes} 字节`);
        }
        if (hasDeclared) expectedTotal = declared;
      }
      if (typeof options.onMetadata === 'function') {
        try { await options.onMetadata({ status, start, existingBytes: existing, totalBytes: expectedTotal }); }
        catch (err) { abortResponse(); throw err; }
      }
      if (status === 206 && existing > 0) {
        const st = await fsp.stat(destPath);
        if (st.size !== existing) throw transportError('network', '续传临时文件大小发生变化');
      }
      fd = await fsp.open(destPath, (status === 206 && existing > 0) ? 'r+' : 'w');
      let position = existing;
      let received = 0;
      for await (const chunk of res) {
        if (signal?.aborted) throw new HttpError(499, 'job_canceled', '任务已取消');
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        if (position + buf.length > maxBytes) {
          throw new HttpError(413, 'download_too_large', `上游响应超过上限 ${maxBytes} 字节`);
        }
        await writeAllAt(fd, buf, position);
        position += buf.length;
        if (onProgress) {
          try { onProgress({ receivedBytes: position, totalBytes: expectedTotal }); } catch { /* 回调异常不影响下载 */ }
        }
      }
      if (expectedEnd !== null) {
        const expectedThis = expectedEnd - start + 1;
        if (received !== expectedThis) throw transportError('network', `上游响应体不完整（${received}/${expectedThis} 字节）`);
      }
      if (hasDeclared && expectedEnd === null && received !== declared) {
        throw transportError('network', `上游响应体不完整（${received}/${declared} 字节）`);
      }
      if (expectedTotal !== null) {
        if (position < expectedTotal) throw transportError('network', `上游响应提前结束（已下载 ${position}/${expectedTotal} 字节）`);
        if (position > expectedTotal) throw transportError('network', `上游响应超过声明总长（${position}/${expectedTotal} 字节）`);
      }
      if (start > 0) resumedBytes += received;
      await fd.close();
      fd = null;
      return { filePath: destPath, size: position, totalBytes: expectedTotal === null ? position : expectedTotal, resumedBytes, attempts: attempt, redirects };
    } catch (err) {
      if (fd) { await fd.close().catch(() => {}); fd = null; }
      if (signal?.aborted || err?.code === 'job_canceled') throw new HttpError(499, 'job_canceled', '任务已取消');
      // 仅磁盘写满（ENOSPC/EDQUOT）为非重试的 disk_full；ECONNRESET 等网络错误继续走下方传输错误映射后 Range 续传
      if (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')) throw new HttpError(507, 'disk_full', '磁盘空间不足，保存失败');
      let mapped = err;
      if (!(err instanceof HttpError)) {
        if (ctx.timedOut) {
          mapped = (opened?.useProxy && ctx.phase === 'proxy')
            ? proxyError('proxy_timeout', '连接代理服务器超时')
            : transportError('timeout', `请求超时（${remainingBudget}ms）`);
        } else if (err && err.code === 'ETIMEDOUT') {
          mapped = transportError('timeout', `请求超时（${safeReason(err)}）`);
        } else if (opened?.useProxy && ctx.phase === 'proxy') {
          mapped = proxyError('proxy_unreachable', `无法连接代理服务器（请检查代理地址/端口/认证）：${safeReason(err)}`);
        } else {
          mapped = transportError('network', `连接上游失败：${safeReason(err)}`);
        }
      }
      const retryable = mapped instanceof HttpError ? DOWNLOAD_RETRYABLE_CODES.has(mapped.code) : true;
      if (!retryable) throw mapped;
      lastErr = mapped;
      try { res?.destroy(); } catch { /* ignore */ }
      try { req?.destroy(); } catch { /* ignore */ }
      if (attempt < maxAttempts) {
        await sleepWithSignal(retryDelayMs * (2 ** (attempt - 1)), signal);
        continue;
      }
      throw mapped;
    } finally {
      if (fd) await fd.close().catch(() => {});
      if (abortListener) { try { signal.removeEventListener('abort', abortListener); } catch { /* ignore */ } }
      if (ctx.timer) clearTimeout(ctx.timer);
      try { ctx.destroyAll(); } catch { /* ignore */ }
    }
  }
  throw lastErr || new HttpError(502, 'archive_download_failed', '上游下载失败');
}
