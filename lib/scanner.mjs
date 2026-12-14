// 壁纸扫描器：递归遍历 roots，把支持的图片/视频文件变成 Wallpaper 记录。
//
// 约定（与客户端 WallpaperCore 保持一致）：
//   - Img         : jpg/jpeg/png/bmp/jfif/avif
//   - Video       : mp4/flv/blv/avi/mov/webm/mkv
//   - AnimatedImg : gif/webp
//   - id = sha1(rootId + ':' + relPath) 的前 16 位，稳定不变（改文件内容也不会变）
//   - relPath 一律用 `/` 分隔，交给客户端后再按本地习惯拼接
//
// 安全：不跟随符号链接（避免环与越过 root）；. 开头的目录/文件与 ignoreDirs 直接跳过；
// 单个 root 最多收录 maxFiles 个文件，超出置 truncated 并停止。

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

    // 先分流：目录进栈，候选文件收集起来批量 stat
    const candidates = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue; // 不跟随符号链接
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || ignore.has(entry.name)) continue;
        dirs.push(relDir ? `${relDir}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile()) continue;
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
