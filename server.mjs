#!/usr/bin/env node
// LiveWallpaper NAS 服务端入口：HTTP 服务 + 路由 + 静态文件 + `/files` 文件流。
//
// 零外部依赖，只用 node:* 内置模块；Node.js v22+ 均可运行。
// 环境变量：
//   PORT       监听端口，默认 8686
//   HOST       监听地址，默认 0.0.0.0
//   DATA_DIR   数据目录，默认 ./data。R33b 起：profiles.json 注册表 + profiles/<id>/{config,playlists,占位,covers}；
//              data/config.json 只保留全局 server 段（旧 roots/scan 迁移到 profiles/default/config.json，
//              旧 config.json 备份为 config.legacy.json；旧 playlists.json/covers 保留作回退）。
//   AUTH_TOKEN 可选访问令牌；设置后 /api（含 /api/profiles*）、/files、/covers 需要 `Authorization: Bearer <token>`
//              （/files、/covers 另允许 ?token=）
//
// 启动流程：初始化 registry/迁移 → 只加载并扫描 default → 监听端口；其它 profile 首次请求时惰性加载。
// 每请求的 profile 由 X-Profile（首选）或 ?profile= 指定，都无 = default；/api/profiles* 不需要 profile 上下文。

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { ProfileRegistry, resolveProfileRequest, DEFAULT_PROFILE_ID } from './lib/profiles.mjs';
import { createPixivAdapter } from './lib/sources/pixiv.mjs';
import { createKemonoAdapter } from './lib/sources/kemono.mjs';
import { registerSource } from './lib/sources/registry.mjs';
import { initNetworkSettings } from './lib/network-settings.mjs';
import { Api, VERSION } from './lib/api.mjs';
import { HttpError, forbidden, notFound, unauthorized } from './lib/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8686);
const HOST = process.env.HOST || '0.0.0.0';
const AUTH_TOKEN = String(process.env.AUTH_TOKEN || '').trim();
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');

/** 请求体上限：1MB */
const MAX_BODY_BYTES = 1024 * 1024;
/** 防御性硬上限：超过这个体积直接断开连接（正常客户端不会走到这里） */
const HARD_BODY_BYTES = 32 * 1024 * 1024;

/** 扩展名 → Content-Type */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.blv': 'video/x-flv',
};

/** WebUI 只允许这几个静态文件，白名单外一律 404（顺带避免静态目录穿越） */
const STATIC_WHITELIST = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/subscriptions.js', 'subscriptions.js'],
  ['/style.css', 'style.css'],
  // R61.4：服务端托管 Pixiv 登录页 + WebUI 登录入口脚本（系统浏览器 OAuth）
  ['/pixiv-login.html', 'pixiv-login.html'],
  ['/pixiv-login.js', 'pixiv-login.js'],
  ['/pixiv-login.css', 'pixiv-login.css'],
  ['/pixiv-entry.js', 'pixiv-entry.js'],
]);

function mimeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** 统一 JSON 响应，顺带禁用缓存（配置与播放列表都是实时数据） */
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/** 一行访问日志：时间 方法 路径 状态码 耗时 [profile] */
function logRequest(req, status, startedAt, profileId = null) {
  const tag = profileId ? ` profile=${profileId}` : '';
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${status} ${Date.now() - startedAt}ms${tag}`);
}

/** 取请求头 X-Profile（Node 对重复头会合并为逗号串；非字符串按空处理） */
function headerProfile(req) {
  const raw = req.headers['x-profile'];
  return typeof raw === 'string' ? raw : '';
}

/** URL 段解码；非法编码返回 400 */
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'invalid_path', '路径包含非法的百分号编码');
  }
}

/** 鉴权：未配置 AUTH_TOKEN 时完全跳过；/files 额外允许 ?token= 以便 <img> 预览 */
function checkAuth(req, url, { allowQueryToken }) {
  if (!AUTH_TOKEN) return;
  const header = String(req.headers.authorization || '');
  const prefix = 'bearer ';
  let token = '';
  if (header.toLowerCase().startsWith(prefix)) token = header.slice(prefix.length).trim();
  if (!token && allowQueryToken) token = String(url.searchParams.get('token') || '').trim();
  if (token !== AUTH_TOKEN) throw unauthorized();
}

/**
 * 读取并解析 JSON 请求体。
 * 先看 Content-Length 早退；超限时把剩余数据丢弃、等流结束再回 413，避免响应还没写出去就断开连接。
 */
function readJsonBody(req) {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return Promise.resolve(undefined);

  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const err = new HttpError(413, 'payload_too_large', `请求体超过上限 ${MAX_BODY_BYTES} 字节`);
    err.closeConnection = true;
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return; // 已判定超限，继续读取但丢弃，等 end 事件再回错误
      size += chunk.length;
      if (size > HARD_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        req.destroy();
        return;
      }
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        const err = new HttpError(413, 'payload_too_large', `请求体超过上限 ${MAX_BODY_BYTES} 字节`);
        err.closeConnection = true;
        reject(err);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'invalid_json', '请求体不是合法 JSON'));
      }
    });

    req.on('error', (err) => {
      reject(new HttpError(400, 'invalid_body', `读取请求体失败：${err.message}`));
    });
    req.on('aborted', () => {
      reject(new HttpError(400, 'request_aborted', '客户端中断了请求'));
    });
  });
}

/** 单段 Range 解析；返回 null 表示忽略 Range，`{unsatisfiable:true}` 表示 416 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return null;

  let start;
  let end;
  if (!startRaw) {
    // `bytes=-N`：最后 N 字节
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? size - 1 : Number(endRaw);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size || start > end) return { unsatisfiable: true };
  return { start, end: Math.min(end, size - 1) };
}

/** 处理 `/files/:rootId/*`（所选 profile 的 roots）：防目录穿越 + 支持 Range（视频预览拖动进度条） */
async function serveFile(req, res, rawPathname, profileId) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  if (!rawPathname.startsWith('/files/')) throw notFound('not_found', '缺少文件路径');

  const raw = rawPathname.slice('/files/'.length);
  const slash = raw.indexOf('/');
  if (slash <= 0) throw notFound('not_found', '文件路径格式应为 /files/<rootId>/<relPath>');

  const rootId = decodeSegment(raw.slice(0, slash));
  const restRaw = raw.slice(slash + 1);
  if (!restRaw) throw notFound('not_found', '缺少文件路径');

  // 逐段解码后立刻拒绝 `..`、编码过的分隔符与空段；resolve 后还会再校验一次，双重保险
  const segments = restRaw.split('/').map(decodeSegment);
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      throw forbidden('forbidden', '非法的文件路径');
    }
  }

  // 只在该 profile 的 roots 中查找（root 必须属于所选 profile；跨 profile root → 404）
  const roots = await api.getProfileRoots(profileId);
  const root = roots.find((item) => item.id === rootId);
  if (!root) throw notFound('root_not_found', `未知 root：${rootId}`);

  const base = path.resolve(root.path);
  const target = path.resolve(base, ...segments);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw forbidden('forbidden', '路径越界');
  }

  // realpath 再校验一次：防止 root 内部有符号链接把访问带出根目录
  let realBase;
  try {
    realBase = await fsp.realpath(base);
  } catch {
    throw notFound('root_not_found', `root 目录不存在：${root.path}`);
  }
  let realTarget;
  try {
    realTarget = await fsp.realpath(target);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw notFound('file_not_found', '文件不存在');
    throw forbidden('forbidden', '无法解析文件真实路径');
  }
  if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
    throw forbidden('forbidden', '路径越界（符号链接）');
  }

  const stat = await fsp.stat(realTarget);
  if (!stat.isFile()) throw notFound('file_not_found', '目标不是普通文件');

  const headers = {
    'Content-Type': mimeFor(realTarget),
    'Accept-Ranges': 'bytes',
    'Last-Modified': stat.mtime.toUTCString(),
    'Cache-Control': 'private, max-age=60',
  };

  const range = req.headers.range ? parseRange(req.headers.range, stat.size) : null;
  if (range && range.unsatisfiable) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }

  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
      'Content-Length': range.end - range.start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(fs.createReadStream(realTarget, { start: range.start, end: range.end }), res);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(fs.createReadStream(realTarget), res);
}

/** 封面 id 必须是 16 位小写十六进制；用它同时完成防目录穿越 */
const COVER_ID_RE = /^[0-9a-f]{16}$/;

/**
 * 处理 `GET /covers/:id`：返回所选 profile 的视频封面 JPEG。
 * id 只允许 16 位 hex，拼出来的路径不可能越出 profiles/<id>/covers。
 */
async function serveCover(req, res, pathname, profileId) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  const id = pathname.slice('/covers/'.length);
  if (!COVER_ID_RE.test(id)) throw notFound('cover_not_found', '封面 id 必须是 16 位十六进制');

  const coversDir = await api.getCoversDir(profileId);
  const file = path.join(coversDir, `${id}.jpg`);
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw notFound('cover_not_found', '封面尚未生成');
    throw err;
  }
  if (!stat.isFile()) throw notFound('cover_not_found', '封面尚未生成');

  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': stat.size,
    'Last-Modified': stat.mtime.toUTCString(),
    'Cache-Control': 'public, max-age=86400',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(fs.createReadStream(file), res);
}

/**
 * 处理 `GET /thumbs/:subscriptionId/:sourceId`：Pixiv 订阅作品缩略图的服务端代理/缓存。
 * 浏览器 `<img>` 带不了 Authorization，所以和 `/files`、`/covers` 一样允许 `?token=`；
 * R-18 缩略图必须显式 `?includeR18=1` 或请求头 `X-Include-R18: 1`（API 返回的 R-18 thumbUrl 已带该参数），
 * 不会向客户端泄露 Pixiv Cookie 或上游地址。
 */
async function serveSubscriptionThumb(req, res, pathname, profileId, searchParams) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  if (!pathname.startsWith('/thumbs/')) throw notFound('not_found', '缺少缩略图路径');
  const raw = pathname.slice('/thumbs/'.length);
  const parts = raw.split('/').map(decodeSegment);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw notFound('not_found', '缩略图路径格式应为 /thumbs/<subscriptionId>/<sourceId>');
  }
  const flag = (value) => ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());
  const includeR18 = flag(searchParams.get('includeR18')) || flag(req.headers['x-include-r18']);
  const thumb = await api.getSubscriptionThumbnail(profileId, parts[0], parts[1], { includeR18 });
  res.writeHead(200, {
    'Content-Type': thumb.contentType,
    'Content-Length': thumb.buffer.length,
    'Cache-Control': 'private, max-age=3600',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(thumb.buffer);
}

/** R61.2：Pixiv 收藏缩略图代理 GET /api/sources/pixiv/bookmarks/illusts/:id/thumb（二进制；鉴权/Profile 规则同 /thumbs） */
async function servePixivBookmarkThumb(req, res, pathname, profileId, searchParams) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  const m = /^\/api\/sources\/pixiv\/bookmarks\/illusts\/([^/]+)\/thumb\/?$/.exec(pathname);
  if (!m) throw notFound('not_found', '收藏缩略图路径格式应为 /api/sources/pixiv/bookmarks/illusts/<id>/thumb');
  const flag = (value) => ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());
  const includeR18 = flag(searchParams.get('includeR18')) || flag(req.headers['x-include-r18']);
  const thumb = await api.getPixivBookmarkThumb(profileId, decodeSegment(m[1]), { includeR18 });
  res.writeHead(200, { 'Content-Type': thumb.contentType, 'Content-Length': thumb.buffer.length, 'Cache-Control': 'private, max-age=3600' });
  if (req.method === 'HEAD') { res.end(); return; }
  res.end(thumb.buffer);
}

/** 处理 `GET /avatars/:subscriptionId`：订阅用户头像的服务端代理/缓存（鉴权/Profile 规则同 /thumbs） */
async function serveSubscriptionAvatar(req, res, pathname, profileId) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  if (!pathname.startsWith('/avatars/')) throw notFound('not_found', '缺少头像路径');
  const raw = pathname.slice('/avatars/'.length);
  const parts = raw.split('/').map(decodeSegment);
  if (parts.length !== 1 || !parts[0]) throw notFound('not_found', '头像路径格式应为 /avatars/<subscriptionId>');
  const avatar = await api.getSubscriptionAvatar(profileId, parts[0]);
  res.writeHead(200, {
    'Content-Type': avatar.contentType,
    'Content-Length': avatar.buffer.length,
    'Cache-Control': 'private, max-age=3600',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(avatar.buffer);
}

/** 处理 `GET /previews/:subscriptionId/:sourceId/:pageIndex`：订阅作品原图页预览（鉴权/Profile 规则同 /thumbs） */
async function serveSubscriptionPreview(req, res, pathname, profileId, searchParams) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  if (!pathname.startsWith('/previews/')) throw notFound('not_found', '缺少预览路径');
  const raw = pathname.slice('/previews/'.length);
  const parts = raw.split('/').map(decodeSegment);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw notFound('not_found', '预览路径格式应为 /previews/<subscriptionId>/<sourceId>/<pageIndex>');
  }
  const pageText = parts[2];
  if (!/^\d{1,6}$/.test(pageText)) throw new HttpError(400, 'invalid_page', '预览页序号必须是非负整数（pageIndex）');
  const pageIndex = Number.parseInt(pageText, 10);
  const flag = (value) => ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());
  const includeR18 = flag(searchParams.get('includeR18')) || flag(req.headers['x-include-r18']);
  const preview = await api.getSubscriptionPreview(profileId, parts[0], parts[1], pageIndex, { includeR18 });
  res.writeHead(200, {
    'Content-Type': preview.contentType,
    'Content-Length': preview.buffer.length,
    'Cache-Control': 'private, max-age=3600',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(preview.buffer);
}

/** 处理 `/` 与 WebUI 静态资源（白名单，其余 404 JSON） */
async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '只支持 GET/HEAD');
  }
  const file = STATIC_WHITELIST.get(pathname);
  if (!file) throw notFound('not_found', `未知路径：${pathname}`);

  const fullPath = path.join(PUBLIC_DIR, file);
  let body;
  try {
    body = await fsp.readFile(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(500, 'public_missing', `WebUI 文件缺失：${file}`);
    throw err;
  }
  res.writeHead(200, {
    'Content-Type': mimeFor(fullPath),
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------------------------------------------------------- 启动

// R33b：多 profile。registry 负责 profiles.json/迁移/default 目录；Api 为每 profile 维护独立 runtime。
// 启动只加载/扫描 default；其它 profile 在首次请求时惰性加载（见 lib/api.mjs）。
const registry = new ProfileRegistry({ dataDir: DATA_DIR });
await registry.init();

// 全局出网代理设置：DATA_DIR/network-settings.json（0600；不写 profile）；未保存时回退 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY/NO_PROXY。
// 必须在创建来源适配器前加载；保存后 http-client 每次请求重新读取，立即生效。
await initNetworkSettings(DATA_DIR, { env: process.env, warn: (msg) => console.warn(msg) });

// 来源适配器：Pixiv 用户订阅 + Kemono 创作者订阅（可用 PIXIV_BASE_URL / KEMONO_BASE_URL 指向本地 mock 测试）
const pixivAdapter = createPixivAdapter({ dataDir: DATA_DIR });
const kemonoAdapter = createKemonoAdapter({ dataDir: DATA_DIR });
registerSource(pixivAdapter);
registerSource(kemonoAdapter);
const sourceAdapters = new Map([[pixivAdapter.id, pixivAdapter], [kemonoAdapter.id, kemonoAdapter]]);

const api = new Api({ registry, pixivAdapter, sourceAdapters });
console.log(`[nas-server] v${VERSION} 数据目录=${DATA_DIR}`);

// 启动先加载 default 并扫一次：让 /api/health 的 wallpaperCount 立刻准确，也让首个页面请求有数据
try {
  const result = await api.init();
  console.log(
    `[nas-server] 默认 profile 启动扫描完成：${result.scanned} 个壁纸，耗时 ${result.durationMs}ms${result.truncated ? '（达到上限已截断）' : ''}`,
  );
} catch (err) {
  console.warn(`[nas-server] 默认 profile 启动加载/扫描失败（服务继续启动）：${err.message}`);
}
try {
  const defaultRoots = await api.getProfileRoots(DEFAULT_PROFILE_ID);
  console.log(`[nas-server] default roots=${defaultRoots.map((root) => `${root.id}:${root.path}`).join(', ') || '（未配置）'}`);
} catch {
  // default 配置不可读时已在上面告警；不阻塞启动
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  let status = 500;
  /** @type {string|null} 本次请求解析出的 profile（仅日志用；/api/profiles* 为 null） */
  let profileId = null;
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const isFiles = pathname === '/files' || pathname.startsWith('/files/');
    const isCovers = pathname === '/covers' || pathname.startsWith('/covers/');
    const isThumbs = pathname === '/thumbs' || pathname.startsWith('/thumbs/');
    const isAvatars = pathname === '/avatars' || pathname.startsWith('/avatars/');
    const isPreviews = pathname === '/previews' || pathname.startsWith('/previews/');
    const isBookmarkThumb = /^\/api\/sources\/pixiv\/bookmarks\/illusts\/[^/]+\/thumb\/?$/.test(pathname);

    // R61.2：收藏缩略图是二进制，需在 JSON API 分发前拦截（token 可走 query，同 /thumbs）
    if (isBookmarkThumb) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await servePixivBookmarkThumb(req, res, pathname, profileId, url.searchParams);
      status = res.statusCode;
      return;
    }

    if (isApi) {
      checkAuth(req, url, { allowQueryToken: false });
      const apiPath = decodeSegment(pathname.slice('/api'.length));
      // /api/profiles* 是 registry 管理、/api/network-settings* 是全局出网代理设置：都不需要 profile 上下文（X-Profile 忽略）
      const isProfilesApi = apiPath === '/profiles' || apiPath.startsWith('/profiles/');
      const isNetworkSettingsApi = apiPath === '/network-settings' || apiPath.startsWith('/network-settings/');
      profileId = isProfilesApi || isNetworkSettingsApi
        ? null
        : resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      const body = await readJsonBody(req);
      const result = await api.handle(req.method, apiPath, url.searchParams, body, profileId || DEFAULT_PROFILE_ID, req.headers);
      status = result.status;
      sendJson(res, result.status, result.payload);
      return;
    }

    if (isFiles) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await serveFile(req, res, pathname, profileId);
      status = res.statusCode;
      return;
    }

    // 封面和 /files 一样：无 AUTH_TOKEN 时不鉴权，启用时同样校验（<img> 只能走 query token）
    if (isCovers) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await serveCover(req, res, pathname, profileId);
      status = res.statusCode;
      return;
    }

    // Pixiv 订阅缩略图代理（/thumbs/<subId>/<sourceId>）：鉴权/Profile 处理与 /covers 相同
    if (isThumbs) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await serveSubscriptionThumb(req, res, pathname, profileId, url.searchParams);
      status = res.statusCode;
      return;
    }

    // 订阅头像代理（/avatars/<subId>）
    if (isAvatars) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await serveSubscriptionAvatar(req, res, pathname, profileId);
      status = res.statusCode;
      return;
    }

    // 订阅作品原图页预览（/previews/<subId>/<sourceId>/<pageIndex>）：鉴权/Profile 规则同 /thumbs；不落盘壁纸库
    if (isPreviews) {
      checkAuth(req, url, { allowQueryToken: true });
      profileId = resolveProfileRequest({ header: headerProfile(req), query: url.searchParams.get('profile') });
      await serveSubscriptionPreview(req, res, pathname, profileId, url.searchParams);
      status = res.statusCode;
      return;
    }

    // WebUI 与静态资源不鉴权（页面本身不含数据，数据请求会带 token）
    await serveStatic(req, res, pathname);
    status = res.statusCode;
  } catch (err) {
    const isKnown = err instanceof HttpError;
    status = isKnown ? err.status : 500;
    if (!isKnown || status >= 500) {
      console.error(`[nas-server] 处理请求失败 ${req.method} ${req.url}：`, err);
    }
    if (res.headersSent) {
      // 已经在往外吐文件了，没法再写 JSON 响应，直接断开
      res.destroy();
      return;
    }
    const headers = {};
    if (isKnown && err.closeConnection) headers.Connection = 'close';
    if (status === 401) headers['WWW-Authenticate'] = 'Bearer';
    // 可选的结构化细节（如 already_subscribed 的 existingId）同时放 error 内与顶层，方便不同客户端解析
    const details = isKnown && err.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : null;
    sendJson(res, status, {
      error: {
        code: isKnown ? err.code : 'internal_error',
        message: isKnown ? err.message : '服务器内部错误',
        ...(details || {}),
      },
      ...(details || {}),
    }, headers);
  } finally {
    logRequest(req, status, startedAt, profileId);
  }
});

server.on('clientError', (err, socket) => {
  // 非法 HTTP 请求（畸形请求行等）：回 400 后断开，避免默认行为把错误打到 stderr 吓人
  if (socket.writable) {
    const body = JSON.stringify({ error: { code: 'bad_request', message: `无法解析的 HTTP 请求：${err.code || err.message}` } });
    socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[nas-server] 监听 http://${HOST}:${PORT}`);
  if (AUTH_TOKEN) {
    console.log('[nas-server] 已启用 AUTH_TOKEN 鉴权（/api 与 /files 需要 Bearer token）');
  } else {
    console.log('[nas-server] 未配置 AUTH_TOKEN：局域网内可用；暴露到公网前务必设置 AUTH_TOKEN');
  }
});

/** 优雅退出：停止接收新连接，2 秒兜底强制退出 */
function shutdown(signal) {
  console.log(`[nas-server] 收到 ${signal}，正在停止…`);
  server.close(() => {
    console.log('[nas-server] 已停止');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  // R60：记录完整堆栈/错误码便于定位；根因应在产生未观察 promise 的位置修复（不能靠 handler 吞掉）
  const detail = reason && typeof reason === 'object' ? `${reason.code ? `[${reason.code}] ` : ''}${reason.stack || reason.message || reason}` : String(reason);
  console.error('[nas-server] 未处理的 Promise 拒绝：', detail);
});
process.on('uncaughtException', (err) => {
  const detail = err && typeof err === 'object' ? `${err.code ? `[${err.code}] ` : ''}${err.stack || err.message || err}` : String(err);
  console.error('[nas-server] 未捕获异常：', detail);
  // 仅已知瞬时 socket 级错误（上游/客户端断开）记录后继续服务；其它未知错误保留 Node 默认退出语义，避免掩盖真实缺陷
  const transient = ['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'].includes(err?.code)
    || /socket hang up/i.test(String(err?.message || ''));
  if (!transient) process.exit(1);
});
