// 全局出网代理设置（所有 Profile / 所有来源适配器共用）。
//
// 持久化：DATA_DIR/network-settings.json（权限 0600；含代理密码，绝不写入 profile JSON / 日志 / 镜像 / 仓库）。
// 未保存过设置时支持环境变量 fallback：HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（小写兼容）+ NO_PROXY；
// 保存过 network-settings.json 后（即使 enabled:false）以该文件为准，不再使用环境变量。
// 支持 http://、https://、socks5://（socks5h:// 等价：域名交给代理解析，存为 socks5）。
// 密码：PUT 留空/缺省=保持已存；clearPassword:true 或 username:'' 清除。
// 内存中保存配置，保存后立即生效（http-client 每次请求读取 getProxyConfig()）；不追溯进行中的请求。

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { HttpError, badRequest } from './errors.mjs';

const FILE_NAME = 'network-settings.json';
const SCHEMES = new Set(['http', 'https', 'socks5']);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** @type {{dataDir:string|null, filePath:string|null, settings:any, source:'default'|'env'|'file'|'invalid', loaded:boolean, warn:(msg:string)=>void}} */
const state = {
  dataDir: null,
  filePath: null,
  settings: defaultSettings(),
  source: 'default',
  loaded: false,
  warn: (msg) => console.warn(msg),
};

function defaultSettings() {
  return {
    schema: 1,
    enabled: false,
    scheme: 'http',
    host: '',
    port: 0,
    username: '',
    password: '',
    noProxy: '',
    updatedAt: null,
  };
}

function cleanString(value) {
  return typeof value === 'string' ? value : '';
}

function formatHost(host) {
  return typeof host === 'string' && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function validateHost(host) {
  if (typeof host !== 'string' || !host.trim()) throw badRequest('invalid_proxy', '代理服务器地址不能为空（例如 http://192.168.1.10:7890）');
  const h = host.trim();
  if (h.length > 253 || CONTROL_RE.test(h) || /[\s/?#@]/.test(h)) throw badRequest('invalid_proxy', '代理服务器地址格式不正确');
  const unbracketed = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (net.isIP(unbracketed)) return unbracketed.toLowerCase();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(unbracketed)) throw badRequest('invalid_proxy', '代理服务器地址格式不正确');
  return unbracketed.toLowerCase();
}

function normalizeScheme(raw) {
  const scheme = cleanString(raw).trim().toLowerCase();
  if (scheme === 'socks5h') return 'socks5';
  if (SCHEMES.has(scheme)) return scheme;
  throw badRequest('invalid_proxy', '代理协议只支持 http://、https://、socks5://（或 socks5h://）');
}

function normalizePort(raw) {
  const text = typeof raw === 'number' ? String(raw) : cleanString(raw).trim();
  if (!/^\d{1,5}$/.test(text)) throw badRequest('invalid_proxy', '代理端口必须是 1-65535 的整数');
  const port = Number.parseInt(text, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('invalid_proxy', '代理端口必须是 1-65535 的整数');
  return port;
}

function validateCredential(value, label, maxLen) {
  if (typeof value !== 'string') throw badRequest('invalid_proxy', `代理${label}格式不正确`);
  if (value.length > maxLen || CONTROL_RE.test(value)) throw badRequest('invalid_proxy', `代理${label}包含非法字符或过长`);
  return value;
}

function decodeUrlPart(raw, label) {
  if (!raw) return '';
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { throw badRequest('invalid_proxy', `代理${label}的 URL 编码不正确`); }
  return validateCredential(decoded, label, label === '密码' ? 512 : 256);
}

/**
 * 解析代理 URL。错误信息不回显原始 URL（可能含密码）。
 * @returns {{scheme:string,host:string,port:number,username:string,password:string,hasPassword:boolean}}
 */
export function parseProxyUrl(raw) {
  if (typeof raw !== 'string') throw badRequest('invalid_proxy', '代理地址必须是字符串');
  const text = raw.trim();
  if (!text || text.length > 2048 || CONTROL_RE.test(text)) throw badRequest('invalid_proxy', '代理地址格式不正确（示例：http://192.168.1.10:7890）');
  if (!/^(?:https?|socks5h?):\/\//i.test(text)) throw badRequest('invalid_proxy', '代理地址必须以 http://、https:// 或 socks5:// 开头（例如 http://192.168.1.10:7890）');
  let url;
  try { url = new URL(text); } catch { throw badRequest('invalid_proxy', '代理地址格式不正确（示例：http://192.168.1.10:7890）'); }
  const scheme = normalizeScheme(url.protocol.replace(':', ''));
  if (!url.hostname) throw badRequest('invalid_proxy', '代理服务器地址不能为空');
  const host = validateHost(url.hostname);
  const portText = url.port;
  if (!portText) throw badRequest('invalid_proxy', '代理地址必须包含端口（例如 http://192.168.1.10:7890）');
  const port = normalizePort(portText);
  // 代理 URL 不允许路径/查询/片段（尾斜杠由用户输入 URL 规范化后可能为空）
  if (url.pathname && url.pathname !== '/') throw badRequest('invalid_proxy', '代理地址只能包含协议、主机、端口和可选认证信息，不能带路径或参数');
  if (url.search || url.hash) throw badRequest('invalid_proxy', '代理地址不能带查询参数或片段（#）');
  const username = decodeUrlPart(url.username, '用户名');
  const passwordRaw = url.password || '';
  const password = passwordRaw ? decodeUrlPart(passwordRaw, '密码') : '';
  return { scheme, host, port, username, password, hasPassword: password.length > 0 };
}

function normalizeNoProxy(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw badRequest('invalid_proxy', 'noProxy 必须是逗号分隔的字符串');
  if (raw.length > 1000 || CONTROL_RE.test(raw)) throw badRequest('invalid_proxy', 'noProxy 格式不正确或过长');
  return raw.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean).join(',');
}

function normalizeStored(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = defaultSettings();
  out.enabled = raw.enabled === true;
  try {
    out.scheme = raw.scheme !== undefined ? normalizeScheme(raw.scheme) : 'http';
    out.host = raw.host ? validateHost(String(raw.host)) : '';
    out.port = raw.port ? normalizePort(raw.port) : 0;
    out.username = raw.username ? validateCredential(String(raw.username), '用户名', 256) : '';
    out.password = raw.password ? validateCredential(String(raw.password), '密码', 512) : '';
    out.noProxy = normalizeNoProxy(raw.noProxy);
    out.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  } catch {
    return null;
  }
  if (out.enabled && (!out.host || !out.port)) return null;
  return out;
}

/** 仅内部使用：包含密码；绝不直接返回给 API/WebUI */
export function getProxyConfig() {
  return { ...state.settings };
}

export function getNetworkSettingsSource() {
  return state.source;
}

/** 生成对外安全视图：绝不返回明文密码/完整含密码 URL */
export function publicNetworkSettingsView(settings = state.settings, source = state.source) {
  const hasPassword = typeof settings.password === 'string' && settings.password.length > 0;
  let proxyUrlMasked = '';
  if (settings.host && settings.port) {
    const auth = settings.username || hasPassword
      ? `${settings.username ? encodeURIComponent(settings.username) : ''}${hasPassword ? ':***' : ''}@`
      : '';
    proxyUrlMasked = `${settings.scheme || 'http'}://${auth}${formatHost(settings.host)}:${settings.port}`;
  }
  return {
    schema: 1,
    enabled: settings.enabled === true,
    scheme: SCHEMES.has(settings.scheme) ? settings.scheme : 'http',
    host: settings.host || '',
    port: settings.port || null,
    username: settings.username || '',
    hasPassword,
    passwordSet: hasPassword,
    noProxy: settings.noProxy || '',
    proxyUrlMasked,
    configured: Boolean(settings.host && settings.port),
    updatedAt: settings.updatedAt || null,
    source,
  };
}

/**
 * 从 PUT/test 请求体合并出候选设置（不保存）。密码规则：留空/缺省=保持已存；clearPassword 或 username='' 清除。
 * 支持 {enabled, proxyUrl} 与 {enabled, scheme, host, port, username?, password?, noProxy?, clearPassword?}。
 */
export function buildSettingsFromInput(body, base = state.settings) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw badRequest('invalid_enabled', 'enabled 必须是布尔值');
  const existing = base || defaultSettings();
  const out = {
    ...defaultSettings(),
    ...existing,
    username: existing.username || '',
    password: existing.password || '',
    noProxy: existing.noProxy || '',
  };
  out.enabled = input.enabled !== undefined ? input.enabled : existing.enabled === true;
  const hasProxyUrl = input.proxyUrl !== undefined;
  const hasSeparate = ['scheme', 'host', 'port'].some((k) => input[k] !== undefined);
  let keepPassword = true;

  if (hasProxyUrl) {
    if (typeof input.proxyUrl !== 'string') throw badRequest('invalid_proxy', 'proxyUrl 必须是字符串');
    const raw = input.proxyUrl.trim();
    if (!raw) {
      // 禁用时允许清空表单；启用时必须有有效代理地址
      if (out.enabled) throw badRequest('invalid_proxy', '启用代理时必须填写代理地址（示例：http://192.168.1.10:7890）');
    } else {
      const parsed = parseProxyUrl(raw);
      const sameTarget = existing.scheme === parsed.scheme && existing.host === parsed.host && existing.port === parsed.port;
      out.scheme = parsed.scheme;
      out.host = parsed.host;
      out.port = parsed.port;
      const urlHasCreds = parsed.username !== '' || parsed.hasPassword;
      if (urlHasCreds) {
        // URL 内显式带认证信息：以 URL 为准；URL 中无密码时同一代理+同一用户名保留已存密码，否则旧密码不跟随到新主机/新账号
        out.username = parsed.username;
        keepPassword = sameTarget && parsed.username === (existing.username || '');
        out.password = parsed.hasPassword ? parsed.password : (keepPassword ? (existing.password || '') : '');
      } else if (sameTarget) {
        // 地址栏只填 scheme://host:port（WebUI 默认回填方式）：同一代理保留已存用户名/密码；
        // 后续独立 username/password 字段可覆盖（password 留空=保持；clearPassword/username='' 才清除）
        out.username = existing.username || '';
        out.password = existing.password || '';
      } else {
        // 换到了新代理地址且 URL 未带认证信息：旧凭据不跟随
        out.username = '';
        out.password = '';
      }
    }
  }
  if (hasSeparate) {
    if (input.scheme !== undefined) out.scheme = normalizeScheme(input.scheme);
    if (input.host !== undefined) out.host = input.host === '' ? '' : validateHost(String(input.host));
    if (input.port !== undefined) out.port = input.port === '' || input.port === null ? 0 : normalizePort(input.port);
  }
  // 独立字段 / 附加字段：username、password、clearPassword
  if (input.username !== undefined) {
    if (typeof input.username !== 'string') throw badRequest('invalid_proxy', '代理用户名格式不正确');
    out.username = validateCredential(input.username, '用户名', 256);
  }
  if (input.clearPassword === true) out.password = '';
  if (out.username === '') out.password = '';
  if (input.password !== undefined && input.password !== null) {
    if (typeof input.password !== 'string') throw badRequest('invalid_proxy', '代理密码格式不正确');
    if (input.password !== '') out.password = validateCredential(input.password, '密码', 512);
    // 空字符串=保持已存（除非 clearPassword / username='' 已清除）
  }
  if (input.noProxy !== undefined) out.noProxy = normalizeNoProxy(input.noProxy);
  if (out.enabled) {
    if (!out.host) throw badRequest('invalid_proxy', '启用代理时必须填写代理服务器地址（示例：http://192.168.1.10:7890）');
    if (!out.port) throw badRequest('invalid_proxy', '启用代理时必须填写代理端口（1-65535）');
  }
  out.schema = 1;
  out.updatedAt = existing.updatedAt || null;
  return out;
}

async function writeSettingsFile(settings) {
  if (!state.filePath) throw new Error('network settings 尚未初始化');
  await fsp.mkdir(state.dataDir, { recursive: true });
  const tmp = path.join(state.dataDir, `.network-settings.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const stored = {
    schema: 1,
    enabled: settings.enabled === true,
    scheme: settings.scheme,
    host: settings.host,
    port: settings.port,
    username: settings.username || '',
    password: settings.password || '',
    noProxy: settings.noProxy || '',
    updatedAt: settings.updatedAt,
  };
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(stored, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, state.filePath);
    await fsp.chmod(state.filePath, 0o600).catch(() => {});
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function envProxySettings(env) {
  if (env.NETWORK_PROXY_ENV_FALLBACK === '0') return null;
  const clamp = (v) => (typeof v === 'string' ? v.trim() : '');
  const raw = clamp(env.HTTPS_PROXY) || clamp(env.https_proxy) || clamp(env.HTTP_PROXY) || clamp(env.http_proxy) || clamp(env.ALL_PROXY) || clamp(env.all_proxy);
  if (!raw) return null;
  try {
    const parsed = parseProxyUrl(raw);
    return {
      ...defaultSettings(),
      enabled: true,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      username: parsed.username,
      password: parsed.password,
      noProxy: normalizeNoProxy(env.NO_PROXY || env.no_proxy || ''),
      updatedAt: null,
    };
  } catch {
    state.warn('[network] 环境变量中的代理地址无效，已忽略（请检查 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY 格式）');
    return null;
  }
}

/**
 * 服务启动时初始化：加载 DATA_DIR/network-settings.json；不存在时回退环境变量；都没有则禁用直连。
 * @param {string} dataDir
 * @param {{env?:Record<string,string|undefined>, warn?:(msg:string)=>void}} [options]
 */
export async function initNetworkSettings(dataDir, options = {}) {
  const env = options.env || process.env;
  if (typeof options.warn === 'function') state.warn = options.warn;
  state.dataDir = dataDir;
  state.filePath = path.join(dataDir, FILE_NAME);
  state.settings = defaultSettings();
  state.source = 'default';
  state.loaded = true;
  let text = null;
  try {
    text = await fsp.readFile(state.filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      state.warn(`[network] 无法读取 ${FILE_NAME}（${err.code || '读取失败'}），暂按未配置处理`);
    }
  }
  if (text !== null) {
    try {
      const parsed = normalizeStored(JSON.parse(text));
      if (!parsed) {
        state.source = 'invalid';
        state.warn(`[network] ${FILE_NAME} 内容无效，已按未配置处理（请重新在 WebUI 保存代理设置）`);
        return { ...state.settings };
      }
      state.settings = parsed;
      state.source = 'file';
      return { ...state.settings };
    } catch {
      state.source = 'invalid';
      state.warn(`[network] ${FILE_NAME} 不是合法 JSON，已按未配置处理（请重新在 WebUI 保存代理设置）`);
      return { ...state.settings };
    }
  }
  const fromEnv = envProxySettings(env);
  if (fromEnv) {
    state.settings = fromEnv;
    state.source = 'env';
  }
  return { ...state.settings };
}

/** 保存新设置（立即生效）；返回对外安全视图。 */
export async function updateNetworkSettings(body) {
  if (!state.filePath) throw new Error('network settings 尚未初始化');
  const candidate = buildSettingsFromInput(body, state.settings);
  candidate.updatedAt = new Date().toISOString();
  await writeSettingsFile(candidate);
  state.settings = candidate;
  state.source = 'file';
  return publicNetworkSettingsView(state.settings, state.source);
}

/** 仅测试/诊断用：重置内存态（不删除文件） */
export function resetNetworkSettingsForTest() {
  state.dataDir = null;
  state.filePath = null;
  state.settings = defaultSettings();
  state.source = 'default';
  state.loaded = false;
}

/** 供 API/test 获取文件路径（不含内容） */
export function getNetworkSettingsFilePath() {
  return state.filePath;
}
