// 壁纸扫描器：递归遍历 roots，把支持的图片/视频文件变成 Wallpaper 记录。
//
// 约定（与客户端 WallpaperCore 保持一致）：
//   - Img         : jpg/jpeg/png/bmp/jfif/avif
//   - Video       : mp4/flv/blv/avi/mov/webm/mkv
//   - AnimatedImg : gif/webp
//   - Work        : 含 work.json 的目录（sanity/works/<source>_<id>/），id 用 work.json.id；
//                   该目录的直接子媒体文件只作为该作品的 pages，不再产生独立壁纸条目
//   - 普通文件 id = sha1(rootId + ':' + relPath) 的前 16 位，稳定不变（改文件内容也不会变）
//   - relPath 一律用 `/` 分隔，交给客户端后再按本地习惯拼接
//
// 安全：不跟随符号链接（避免环与越过 root）；. 开头的目录/文件与 ignoreDirs 直接跳过；
// 单个 root 最多收录 maxFiles 个文件，超出置 truncated 并停止（Work 算 1 项）。

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** 图片扩展名（小写、不带点） */
export const IMG_EXTS = ['jpg', 'jpeg', 'png', 'bmp', 'jfif', 'avif'];
/** 视频扩展名 */
export const VIDEO_EXTS = ['mp4', 'flv', 'blv', 'avi', 'mov', 'webm', 'mkv'];
/** 动图扩展名 */
export const ANIM_EXTS = ['gif', 'webp'];

const IMG_SET = new Set(IMG_EXTS);
const VIDEO_SET = new Set(VIDEO_EXTS);
const ANIM_SET = new Set(ANIM_EXTS);

/** 扫描时永远忽略的目录名（配置里的 ignoreDirs 会追加） */
export const DEFAULT_IGNORE_DIRS = ['.metadata', '.cache', 'node_modules'];

/** 单次 stat 的并发上限，避免大目录一次排几千个 syscall */
const STAT_CONCURRENCY = 64;

/** Work 封面用的媒体扩展名 → MIME；与 server.mjs 的 /files 响应保持同一套 */
const MEDIA_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  bmp: 'image/bmp',
  avif: 'image/avif',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  blv: 'video/x-flv',
};

function mediaMime(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return MEDIA_MIME[ext] || 'application/octet-stream';
}

/** 只接受字符串并 trim；null/undefined/数字等一律当空 */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 页面 file 必须是作品目录内的单个文件名，不能带路径分隔符或越级 */
function isSafeFileName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

/**
 * 按扩展名判断壁纸类型。
 * @param {string} ext 扩展名（带不带点都行，大小写不敏感）
 * @returns {'Img'|'Video'|'AnimatedImg'|null} 不支持的类型返回 null
 */
export function classifyExt(ext) {
  const clean = String(ext || '').replace(/^\./, '').toLowerCase();
  if (!clean) return null;
  if (IMG_SET.has(clean)) return 'Img';
  if (VIDEO_SET.has(clean)) return 'Video';
  if (ANIM_SET.has(clean)) return 'AnimatedImg';
  return null;
}

/**
 * 生成壁纸稳定 id：sha1(rootId + ':' + relPath) 前 16 位十六进制。
 * @param {string} rootId
 * @param {string} relPath 使用 `/` 分隔的相对路径
 */
export function wallpaperId(rootId, relPath) {
  return crypto.createHash('sha1').update(`${rootId}:${relPath}`, 'utf8').digest('hex').slice(0, 16);
}

/** metadata-only 页面 remoteUrl 长度上限（只做格式/长度校验，不校验可达性、不发起网络请求） */
const REMOTE_URL_MAX = 2048;
/** 合法 work.json state 值；缺省/未知按 local 处理（未知值记 warning，不让作品失败） */
const WORK_STATES = new Set(['local', 'metadata-only']);

/**
 * 解析页面 remoteUrl：只接受 http/https 且长度不超过上限；只做字符串/URL 解析，不访问网络。
 * @returns {{url:string|null, error:string}} 空值不视为错误
 */
function parseRemoteUrl(value) {
  const raw = cleanText(value);
  if (!raw) return { url: null, error: '' };
  if (raw.length > REMOTE_URL_MAX) return { url: null, error: `超过 ${REMOTE_URL_MAX} 字符` };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: null, error: '不是合法 URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: null, error: '只支持 http/https' };
  }
  return { url: raw, error: '' };
}

/** 解析页面可选 size（非负数字）/ mime（字符串）；不合法记 warning 并忽略该项 */
function parsePageMeta(entry, index, workRel, warnings) {
  let size = null;
  if (entry.size !== undefined && entry.size !== null && entry.size !== '') {
    let num = Number.NaN;
    if (typeof entry.size === 'number') num = entry.size;
    else if (typeof entry.size === 'string' && entry.size.trim() !== '') num = Number(entry.size);
    if (Number.isFinite(num) && num >= 0) {
      size = num;
    } else {
      warnings.push({ path: workRel, error: `pages[${index}].size 无效（需非负数字），已忽略` });
    }
  }
  const mime = cleanText(entry.mime) || null;
  return { size, mime };
}

/**
 * 读取并校验目录里的 work.json，构造成一条 `type: "Work"` 记录。
 * 任何导致作品不可用的原因都会写进 warnings 并返回 null（坏 JSON 不影响其它文件）。
 *
 * R33a 扩展（schema 1 向后兼容）：
 *   - state：缺省 local；metadata-only 时页面文件可不落地；
 *   - subscriptionId：仅透出，不用于抓取/外键；
 *   - pages 可带 remoteUrl/size/mime（存在时透出；不下载、不校验可达性、不写缓存）；
 *   - metadata-only 无本地封面时 cover=null（不伪造 /files 封面）；
 *   - state=local 保持现有严格行为。
 * @param {{base:string, relDir:string, rootId:string, fileEntries:import('node:fs').Dirent[], warnings:{path:string,error:string}[]}} ctx
 */
async function buildWorkRecord({ base, relDir, rootId, fileEntries, warnings }) {
  const workRel = relDir ? `${relDir}/work.json` : 'work.json';
  const fail = (message) => {
    warnings.push({ path: workRel, error: message });
    return null;
  };

  let workStat;
  try {
    workStat = await fsp.stat(path.join(base, workRel));
  } catch (err) {
    return fail(`无法读取 work.json：${err.code || err.message}`);
  }

  let raw;
  try {
    raw = JSON.parse(await fsp.readFile(path.join(base, workRel), 'utf8'));
  } catch (err) {
    return fail(`work.json 解析失败：${err.code || err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('work.json 顶层必须是对象');

  const id = cleanText(raw.id);
  const source = cleanText(raw.source);
  const sourceId = cleanText(raw.sourceId);
  if (!id || !source || !sourceId) return fail('work.json 缺少关键字段（id/source/sourceId）');
  if (!Array.isArray(raw.pages) || raw.pages.length === 0) return fail('work.json 缺少 pages 或 pages 为空');

  // R33a：state / subscriptionId 透出字段
  const stateRaw = cleanText(raw.state);
  let state = 'local';
  if (stateRaw) {
    if (WORK_STATES.has(stateRaw)) state = stateRaw;
    else warnings.push({ path: workRel, error: `state 值无效：${stateRaw}，已按 local 处理` });
  }
  const isMetadataWork = state === 'metadata-only';
  const subscriptionId = cleanText(raw.subscriptionId) || null;

  // 现有 local 作品保持 cover 必填；metadata-only 允许无 cover（无本地封面时 cover=null）
  const coverFile = cleanText(raw.cover);
  if (!isMetadataWork && !coverFile) return fail('work.json 缺少 cover');

  const fileSet = new Set(fileEntries.map((entry) => entry.name));
  /** @type {any[]} 本地页（file 存在且类型支持）：保留现有 local 字段 */
  const localListed = [];
  /** @type {any[]} metadata 页（只有远程元数据，不产生本地 relPath 访问） */
  const metaListed = [];
  let missingKey = '';

  raw.pages.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      if (isMetadataWork) warnings.push({ path: workRel, error: `pages[${index}] 必须是对象，已跳过` });
      else missingKey = missingKey || `pages[${index}] 必须是对象`;
      return;
    }

    // 页面号：local 保持现有“缺失回退序号”；metadata-only 必须有数字 page
    const pageNumberRaw = typeof entry.page === 'number' || (typeof entry.page === 'string' && entry.page.trim() !== '')
      ? Number(entry.page)
      : Number.NaN;
    const hasPageNumber = Number.isFinite(pageNumberRaw);
    const pageNumber = hasPageNumber ? Math.trunc(pageNumberRaw) : Number.NaN;
    if (isMetadataWork && !hasPageNumber) {
      warnings.push({ path: workRel, error: `pages[${index}] 缺少合法 page，已跳过` });
      return;
    }

    // remoteUrl / size / mime：仅透出元数据；不校验可达性、不发起任何网络请求
    const remote = parseRemoteUrl(entry.remoteUrl);
    if (remote.error) {
      warnings.push({ path: workRel, error: `pages[${index}].remoteUrl 无效（${remote.error}），已忽略` });
    }
    const remoteUrl = remote.url;
    const meta = parsePageMeta(entry, index, workRel, warnings);

    const file = cleanText(entry.file);
    let localReason = '';
    if (!file) localReason = 'missing';
    else if (!isSafeFileName(file)) localReason = 'unsafe';
    else if (!fileSet.has(file)) localReason = 'absent';
    else if (!classifyExt(path.extname(file))) localReason = 'badtype';

    if (!localReason) {
      // 本地文件存在：保留现有 relPath/type 逻辑
      localListed.push({
        page: hasPageNumber ? pageNumber : localListed.length,
        name: file,
        relPath: relDir ? `${relDir}/${file}` : file,
        type: classifyExt(path.extname(file)),
        order: index,
        remoteUrl,
        mime: meta.mime,
      });
      return;
    }

    if (!isMetadataWork) {
      // state=local：保持现有严格行为（缺 file 失败；文件缺失/类型不支持跳过并告警）
      if (localReason === 'missing' || localReason === 'unsafe') {
        missingKey = missingKey || `pages[${index}].file 缺失或不是合法文件名`;
      } else if (localReason === 'absent') {
        // 页面文件不在了：跳过该页，但不影响同一作品的其它页
        warnings.push({ path: workRel, error: `页面文件不存在：${file}` });
      } else if (localReason === 'badtype') {
        warnings.push({ path: workRel, error: `不支持的页面类型：${file}` });
      }
      return;
    }

    // state=metadata-only：本地不可用时，有 remoteUrl 即作为元数据页；否则跳过/告警
    if (remoteUrl) {
      if (localReason === 'unsafe' || localReason === 'badtype') {
        const why = localReason === 'unsafe' ? '非法文件名' : '不支持的类型';
        warnings.push({ path: workRel, error: `pages[${index}].file 不可用（${why}），已按 metadata-only 页处理` });
      }
      metaListed.push({ page: pageNumber, remoteUrl, size: meta.size, mime: meta.mime, order: index });
      return;
    }
    const reasonText =
      localReason === 'absent' ? `页面文件不存在且无 remoteUrl：${file}`
        : localReason === 'badtype' ? `不支持的页面类型且无 remoteUrl：${file}`
          : localReason === 'unsafe' ? `pages[${index}].file 不是合法文件名且无 remoteUrl`
            : `pages[${index}] 缺少 file/remoteUrl`;
    warnings.push({ path: workRel, error: `${reasonText}，已跳过` });
  });

  if (missingKey) return fail(missingKey);
  if (localListed.length === 0 && metaListed.length === 0) return fail('work.json 没有可用的页面文件');

  // pages 按 page 升序；page 相同或缺失时保持 work.json 里的原始顺序
  const byPage = (a, b) => a.page - b.page || a.order - b.order;
  localListed.sort(byPage);

  // 读取本地页面大小用于 size（页面总大小）；读不到的文件按缺页处理。
  // metadata-only 下本地文件不可读但存在 remoteUrl 时降级为元数据页（不产生本地 relPath）。
  const stats = await Promise.all(
    localListed.map(async (page) => {
      try {
        const stat = await fsp.stat(path.join(base, ...page.relPath.split('/')));
        return { ...page, fileSize: stat.size };
      } catch (err) {
        if (isMetadataWork && page.remoteUrl) {
          warnings.push({
            path: workRel,
            error: `页面文件无法读取，已按 metadata-only 页处理：${page.name}（${err.code || err.message}）`,
          });
          return { ...page, downgraded: true };
        }
        warnings.push({ path: workRel, error: `页面文件无法读取：${page.name}（${err.code || err.message}）` });
        return null;
      }
    }),
  );
  const localPages = [];
  for (const page of stats) {
    if (!page) continue;
    if (page.downgraded) {
      metaListed.push({ page: page.page, remoteUrl: page.remoteUrl, size: null, mime: page.mime || null, order: page.order });
    } else {
      localPages.push(page);
    }
  }
  metaListed.sort(byPage);

  // 合并 local/metadata 页并排序（page 升序、同页保持 work.json 原始顺序）
  const combined = [
    ...localPages.map((page) => ({ kind: 'local', order: page.order, page: page.page, local: page })),
    ...metaListed.map((page) => ({ kind: 'meta', order: page.order, page: page.page, meta: page })),
  ].sort(byPage);

  if (combined.length === 0) return fail('work.json 没有可用的页面文件');

  const pages = combined.map((item) => {
    if (item.kind === 'local') {
      const page = item.local;
      const out = { page: page.page, name: page.name, relPath: page.relPath, type: page.type };
      // 本地页可附带远程元数据（存在时透出；size 仍以本地文件/作品总大小为准，避免误导远端缓存校验）
      if (page.remoteUrl) out.remoteUrl = page.remoteUrl;
      if (page.mime) out.mime = page.mime;
      return out;
    }
    const meta = item.meta;
    const out = { page: meta.page, remoteUrl: meta.remoteUrl };
    if (meta.size !== null && meta.size !== undefined) out.size = meta.size;
    if (meta.mime) out.mime = meta.mime;
    return out;
  });

  // cover：本地封面存在时用本地 /files URL；metadata-only 无本地封面时 null（不伪造、不下载）
  let cover = null;
  if (!isMetadataWork) {
    let coverPage = localPages.find((page) => page.name === coverFile);
    if (!coverPage) {
      coverPage = localPages[0];
      warnings.push({ path: workRel, error: `cover 指向的页面不可用：${coverFile}，已改用 ${coverPage.name}` });
    }
    cover = { url: fileUrl({ rootId, relPath: coverPage.relPath }), mime: mediaMime(coverPage.name) };
  } else if (coverFile) {
    const coverPage = localPages.find((page) => page.name === coverFile);
    if (coverPage) {
      cover = { url: fileUrl({ rootId, relPath: coverPage.relPath }), mime: mediaMime(coverPage.name) };
    } else if (isSafeFileName(coverFile) && fileSet.has(coverFile) && classifyExt(path.extname(coverFile))) {
      // 本地存在但不是作品页（单独的封面图）：同样直接用本地文件，不发起任何请求
      const rel = relDir ? `${relDir}/${coverFile}` : coverFile;
      cover = { url: fileUrl({ rootId, relPath: rel }), mime: mediaMime(coverFile) };
    } else {
      warnings.push({ path: workRel, error: `metadata-only 作品没有本地封面：${coverFile}，cover 置为 null` });
    }
  }

  const title = cleanText(raw.title) || `作品 ${sourceId}`;
  const out = {
    id,
    rootId,
    relPath: workRel,
    name: title,
    title,
    type: 'Work',
    source,
    sourceId,
    author: cleanText(raw.author) || null,
    authorId: cleanText(raw.authorId) || null,
    sourceUrl: cleanText(raw.sourceUrl) || null,
    state,
    subscriptionId,
    pageCount: pages.length,
    cover,
    pages,
    size: localPages.reduce((sum, page) => sum + (Number(page.fileSize) || 0), 0),
    mtime: workStat.mtime.toISOString(),
  };
  // R58：透出 work.json 的图包完成标记（仅存在时附加，旧 Work 索引形状保持不变），供订阅 DTO/缓存保留 archiveIncluded
  const archived = raw.archiveIncluded === true || (Array.isArray(raw.archivesIncluded) && raw.archivesIncluded.length > 0);
  if (archived) {
    out.archiveIncluded = true;
    out.archivesIncluded = Array.isArray(raw.archivesIncluded)
      ? raw.archivesIncluded.filter((x) => x && typeof x === 'object').map((x) => ({ name: cleanText(x.name) || '', imageCount: Number(x.imageCount) || 0 }))
      : [];
    out.archiveCount = Number(raw.archiveCount) || out.archivesIncluded.length || 0;
  }
  return out;
}

/**
 * 扫描单个 root。
 * @param {{id:string,label?:string,path:string}} root
 * @param {{limit:number, ignoreDirs?:Set<string>|string[]}} options
 * @returns {Promise<{items:any[], truncated:boolean, warnings:{path:string,error:string}[]}>}
 */
export async function scanRoot(root, { limit, ignoreDirs = [] } = {}) {
  const max = Number.isFinite(limit) && limit > 0 ? limit : 20000;
  const ignore = new Set([...DEFAULT_IGNORE_DIRS, ...(ignoreDirs instanceof Set ? [...ignoreDirs] : ignoreDirs || [])]);
  const base = path.resolve(String(root.path || ''));
  const items = [];
  const warnings = [];
  let truncated = false;

  if (!root.path) {
    warnings.push({ path: '', error: 'root 未配置 path' });
    return { items, truncated, warnings };
  }

  // 用显式栈做深度优先遍历，避免深层目录递归爆栈
  const dirs = [''];
  while (dirs.length > 0) {
    if (items.length >= max) {
      truncated = true;
      break;
    }
    const relDir = dirs.pop();
    let entries;
    try {
      entries = await fsp.readdir(path.join(base, relDir), { withFileTypes: true });
    } catch (err) {
      // 目录不存在、无权限、非目录：记一条警告后跳过，不影响其它 root
      warnings.push({ path: relDir || '.', error: String(err.code || err.message) });
      continue;
    }

    // 先分流：目录进栈，文件留给后面处理（作品目录的媒体只进 pages）
    const fileEntries = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue; // 不跟随符号链接
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || ignore.has(entry.name)) continue;
        dirs.push(relDir ? `${relDir}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile()) continue;
      fileEntries.push(entry);
    }

    // 目录里有 work.json：整目录视为一个作品，直接子文件不再单独产生壁纸条目
    const hasWorkManifest = fileEntries.some((entry) => entry.name === 'work.json');
    if (hasWorkManifest) {
      const work = await buildWorkRecord({ base, relDir, rootId: root.id, fileEntries, warnings });
      if (work) {
        if (items.length >= max) {
          truncated = true;
          break;
        }
        items.push(work);
      }
      continue;
    }

    const candidates = [];
    for (const entry of fileEntries) {
      const type = classifyExt(path.extname(entry.name));
      if (!type) continue;
      candidates.push({ name: entry.name, type });
    }

    // 分块并发 stat，既比逐个 await 快，又不会一次压满线程池
    for (let i = 0; i < candidates.length; i += STAT_CONCURRENCY) {
      if (items.length >= max) {
        truncated = true;
        break;
      }
      const chunk = candidates.slice(i, i + STAT_CONCURRENCY);
      const stats = await Promise.all(
        chunk.map(async (c) => {
          const rel = relDir ? `${relDir}/${c.name}` : c.name;
          try {
            return { ...c, rel, stat: await fsp.stat(path.join(base, rel)) };
          } catch (err) {
            warnings.push({ path: rel, error: String(err.code || err.message) });
            return null;
          }
        }),
      );
      for (const hit of stats) {
        if (!hit || !hit.stat || !hit.stat.isFile()) continue;
        if (items.length >= max) {
          truncated = true;
          break;
        }
        items.push({
          id: wallpaperId(root.id, hit.rel),
          rootId: root.id,
          relPath: hit.rel,
          name: hit.name,
          type: hit.type,
          size: hit.stat.size,
          mtime: hit.stat.mtime.toISOString(),
          cover: null,
        });
      }
    }
  }

  // 同一目录内 readdir 顺序依赖文件系统，这里统一按 relPath 排序，保证分页稳定
  items.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { items, truncated, warnings };
}

/**
 * 扫描全部 roots，汇总成一个数组。
 * @param {{id:string,label?:string,path:string}[]} roots
 * @param {{maxFiles?:number, ignoreDirs?:string[]}} options
 * @returns {Promise<{items:any[], truncated:boolean, warnings:{path:string,error:string}[]}>}
 */
export async function scanAll(roots, { maxFiles = 20000, ignoreDirs = [] } = {}) {
  const all = [];
  const warnings = [];
  let truncated = false;
  for (const root of Array.isArray(roots) ? roots : []) {
    if (all.length >= maxFiles) {
      truncated = true;
      break;
    }
    const res = await scanRoot(root, { limit: maxFiles - all.length, ignoreDirs });
    all.push(...res.items);
    warnings.push(...res.warnings.map((w) => ({ ...w, rootId: root.id })));
    truncated = truncated || res.truncated;
  }
  return { items: all, truncated, warnings };
}

/**
 * 从 Wallpaper 记录推出 `/files/...` 的 URL 路径（逐段 URL 编码）。
 * @param {{rootId:string, relPath:string}} wallpaper
 */
export function fileUrl(wallpaper) {
  const segments = String(wallpaper.relPath || '').split('/').map(encodeURIComponent);
  return `/files/${encodeURIComponent(wallpaper.rootId)}/${segments.join('/')}`;
}
