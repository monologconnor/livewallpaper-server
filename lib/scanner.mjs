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

/**
 * 读取并校验目录里的 work.json，构造成一条 `type: "Work"` 记录。
 * 任何导致作品不可用的原因都会写进 warnings 并返回 null（坏 JSON 不影响其它文件）。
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
  const coverFile = cleanText(raw.cover);
  if (!coverFile) return fail('work.json 缺少 cover');

  const fileSet = new Set(fileEntries.map((entry) => entry.name));
  const listed = [];
  let missingKey = '';
  raw.pages.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      missingKey = missingKey || `pages[${index}] 必须是对象`;
      return;
    }
    const file = cleanText(entry.file);
    if (!file || !isSafeFileName(file)) {
      missingKey = missingKey || `pages[${index}].file 缺失或不是合法文件名`;
      return;
    }
    if (!fileSet.has(file)) {
      // 页面文件不在了：跳过该页，但不影响同一作品的其它页
      warnings.push({ path: workRel, error: `页面文件不存在：${file}` });
      return;
    }
    const type = classifyExt(path.extname(file));
    if (!type) {
      warnings.push({ path: workRel, error: `不支持的页面类型：${file}` });
      return;
    }
    const pageNumber = typeof entry.page === 'number' || (typeof entry.page === 'string' && entry.page.trim() !== '')
      ? Number(entry.page)
      : Number.NaN;
    listed.push({
      page: Number.isFinite(pageNumber) ? Math.trunc(pageNumber) : listed.length,
      name: file,
      relPath: relDir ? `${relDir}/${file}` : file,
      type,
      order: index,
    });
  });
  if (missingKey) return fail(missingKey);
  if (listed.length === 0) return fail('work.json 没有可用的页面文件');

  // pages 按 page 升序；page 相同或缺失时保持 work.json 里的原始顺序
  listed.sort((a, b) => a.page - b.page || a.order - b.order);

  // 读取页面大小用于 size（页面总大小）；读不到的文件按缺页处理
  const stats = await Promise.all(
    listed.map(async (page) => {
      try {
        const stat = await fsp.stat(path.join(base, ...page.relPath.split('/')));
        return { ...page, size: stat.size };
      } catch (err) {
        warnings.push({ path: workRel, error: `页面文件无法读取：${page.name}（${err.code || err.message}）` });
        return null;
      }
    }),
  );
  const withSize = stats.filter(Boolean);
  if (withSize.length === 0) return fail('work.json 没有可用的页面文件');

  const pages = withSize.map(({ page, name, relPath, type }) => ({ page, name, relPath, type }));
  let coverPage = pages.find((page) => page.name === coverFile);
  if (!coverPage) {
    coverPage = pages[0];
    warnings.push({ path: workRel, error: `cover 指向的页面不可用：${coverFile}，已改用 ${coverPage.name}` });
  }

  const title = cleanText(raw.title) || `作品 ${sourceId}`;
  return {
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
    pageCount: pages.length,
    cover: { url: fileUrl({ rootId, relPath: coverPage.relPath }), mime: mediaMime(coverPage.name) },
    pages,
    size: withSize.reduce((sum, page) => sum + (Number(page.size) || 0), 0),
    mtime: workStat.mtime.toISOString(),
  };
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
