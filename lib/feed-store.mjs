// 订阅预埋占位存储（R33a）：sources / subscriptions / candidates / preferences。
//
// 每个 profile 一份（per-profile 维度预留）：
//   <profileDir>/sources.json       { schema: 1, items: [] }
//   <profileDir>/subscriptions.json { schema: 1, items: [] }
//   <profileDir>/candidates.json    { schema: 1, items: [] }
//   <profileDir>/preferences.json   { schema: 1, items: [] }
//
// 约定：
//   - 33a 只做占位：不写订阅/候选/偏好业务数据；init() 只创建缺失的空文件、修复损坏文件；
//   - 读盘宽松：接受数组（旧/手写）或 { items: [] }，丢弃非对象条目，不校验条目字段；
//   - 损坏（JSON 解析失败或结构不合法）→ 备份为 `<file>.bak` 并重建空文件（记 warn）；
//   - 写入一律原子写（复用 store.mjs 的 writeJsonAtomic）；
//   - 默认目录 = 调用方传入的 dataDir（33a 无 profile 上下文）；33b 接入后传 profileDir
//     （profiles/<id>）。resolveProfileDataDir 只做路径归一化与“不越出数据根”校验，
//     不实现 profile ID 校验 / profiles.json（由 33b 负责）；
//   - 不抓取、不下载、不读写凭证。
//
// 未来条目 schema 预留（仅约定，不实现写入校验/业务）：
//   subscriptions: { id, source, target, enabled, intervalMin, lastSyncAt, lastError }
//   candidates:    { id, source, sourceId, author, title, tags, pagesMeta, score, verdict, reasons }
//   preferences:   用户反馈/嵌入缓存占位（items: []）
//   sources:       { id, name, ... }（已配置来源；适配器注册表在 lib/sources/registry.mjs）

import fsp from 'node:fs/promises';
import path from 'node:path';

import { writeJsonAtomic } from './store.mjs';

/** 占位文件 schema 版本 */
export const FEED_SCHEMA = 1;

/** 四类占位存储 -> 文件名 */
export const FEED_FILES = Object.freeze({
  sources: 'sources.json',
  subscriptions: 'subscriptions.json',
  candidates: 'candidates.json',
  preferences: 'preferences.json',
});

/** 四类占位存储的固定顺序 */
export const FEED_KINDS = Object.freeze(['sources', 'subscriptions', 'candidates', 'preferences']);

/** 空占位文件内容（每次返回新对象） */
export function emptyFeedFile() {
  return { schema: FEED_SCHEMA, items: [] };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析占位存储目录（per-profile 预留）。
 *
 * - 33a 默认：不传 profileDir → 直接使用 baseDataDir；
 * - 33b 接入：传 profileDir（如 `profiles/<id>`，相对则基于 baseDataDir 解析，绝对则原样解析）；
 * - 解析后必须仍位于 baseDataDir 之下（不允许 `..` 或外部绝对路径越出数据根）；
 * - 不做 profile ID 格式/存在性校验（属于 33b）。
 *
 * @param {string} baseDataDir 数据根（如 DATA_DIR）
 * @param {string} [profileDir] 可选的 profile 子目录
 * @returns {string} 归一化后的绝对目录
 */
export function resolveProfileDataDir(baseDataDir, profileDir) {
  if (typeof baseDataDir !== 'string' || !baseDataDir.trim() || baseDataDir.includes('\0')) {
    throw new TypeError('baseDataDir 必须是非空路径字符串');
  }
  const base = path.resolve(baseDataDir.trim());
  if (profileDir === undefined || profileDir === null || profileDir === '') return base;
  if (typeof profileDir !== 'string' || profileDir.includes('\0')) {
    throw new TypeError('profileDir 必须是不含空字符的路径字符串');
  }
  const resolved = path.resolve(base, profileDir.trim());
  const rel = path.relative(base, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`profileDir 越出数据根目录：${profileDir}`);
  }
  return resolved;
}

/** 把读到的占位文件内容规范化成条目数组；不合法返回 null（由调用方备份重建） */
function normalizeFeedItems(raw) {
  let list;
  if (Array.isArray(raw)) {
    // 宽松兼容：手写/旧格式直接是数组
    list = raw;
  } else if (isPlainObject(raw) && Array.isArray(raw.items)) {
    list = raw.items;
  } else {
    return null;
  }
  // 只保留对象条目（只读透出，不校验/不裁剪条目字段）
  return list.filter(isPlainObject).map((item) => ({ ...item }));
}

/** 损坏文件备份为 `.bak`（失败也继续，上层会用空内容覆盖） */
async function backupCorrupt(file, warn, reason) {
  const bak = `${file}.bak`;
  try {
    await fsp.rename(file, bak);
    warn(`[feed-store] ${path.basename(file)} ${reason}，已备份为 ${path.basename(bak)} 并重建空内容`);
  } catch (err) {
    warn(`[feed-store] ${path.basename(file)} ${reason}且无法备份（${err.message}），将用空内容覆盖`);
  }
}

/**
 * 读一个占位文件：
 *   - 不存在 → 写入空占位文件并返回 []（“新 profile 自动空文件”）；
 *   - 解析失败 / 结构不合法 → 备份 .bak + 写空占位文件 + 返回 []；
 *   - 合法 → 宽泛规范化后返回条目数组（不写盘）。
 * @param {string} file
 * @param {(msg:string)=>void} warn
 * @returns {Promise<any[]>}
 */
async function loadFeedFile(file, warn) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      await writeJsonAtomic(file, emptyFeedFile());
      return [];
    }
    throw err;
  }

  let raw;
  let parseError = null;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    parseError = err;
  }

  if (parseError) {
    await backupCorrupt(file, warn, `解析失败（${parseError.message}）`);
    await writeJsonAtomic(file, emptyFeedFile());
    return [];
  }

  const items = normalizeFeedItems(raw);
  if (items === null) {
    await backupCorrupt(file, warn, '结构不合法（应为 {schema:1, items:[]} 或数组）');
    await writeJsonAtomic(file, emptyFeedFile());
    return [];
  }
  return items;
}

/**
 * 每 profile 的占位存储门面。
 * 只提供读取快照与初始化；不提供业务写入方法（写入接口在 API 层固定 501）。
 */
export class FeedStore {
  /**
   * @param {{dataDir:string, warn?:(msg:string)=>void}} options
   */
  constructor({ dataDir, warn = console.warn } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new TypeError('FeedStore 需要 dataDir');
    }
    this.dataDir = path.resolve(dataDir.trim());
    this.warn = typeof warn === 'function' ? warn : console.warn;
    /** @type {Record<string,string>} */
    this.paths = Object.fromEntries(FEED_KINDS.map((kind) => [kind, path.join(this.dataDir, FEED_FILES[kind])]));
    /** @type {{sources:any[], subscriptions:any[], candidates:any[], preferences:any[]}} */
    this.items = { sources: [], subscriptions: [], candidates: [], preferences: [] };
    this._initPromise = null;
  }

  /**
   * 初始化：确保数据目录存在；缺失的占位文件创建为空，损坏的备份重建。
   * 幂等：并发/重复调用共享同一个初始化 Promise。
   */
  init() {
    if (!this._initPromise) this._initPromise = this._init();
    return this._initPromise;
  }

  async _init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    for (const kind of FEED_KINDS) {
      // 顺序读取，避免同一目录下多个 .bak 重建时相互干扰
      this.items[kind] = await loadFeedFile(this.paths[kind], this.warn);
    }
    return this;
  }

  /**
   * 某类占位数据的只读快照（深拷贝，防止调用方改动内存状态）。
   * @param {'sources'|'subscriptions'|'candidates'|'preferences'} kind
   * @returns {any[]}
   */
  snapshot(kind) {
    if (!FEED_KINDS.includes(kind)) throw new Error(`未知占位存储类型：${kind}`);
    return structuredClone(this.items[kind]);
  }
}
