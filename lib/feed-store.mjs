// 来源订阅存储：sources / subscriptions / candidates / preferences（每 profile 一份）。
//
//   <profileDir>/sources.json       { schema: 1, items: [] }   已配置来源（当前无写入入口）
//   <profileDir>/subscriptions.json { schema: 1, items: [] }   Pixiv 用户订阅（可写）
//   <profileDir>/candidates.json    { schema: 1, items: [] }   候选池（R33a 占位，当前无业务写入）
//   <profileDir>/preferences.json   { schema: 1, items: [] }   喜欢/落盘记录等本地偏好（服务端内部写）
//
// 约定：
//   - 读盘宽松：接受数组（旧/手写）或 { items: [] }，丢弃非对象条目，不校验条目字段；
//   - 损坏（JSON 解析失败或结构不合法）→ 备份为 `<file>.bak` 并重建空文件（记 warn）；
//   - 写入一律原子写（复用 store.mjs 的 writeJsonAtomic）；旧 R33a 空文件/旧数组格式无需迁移，直接兼容；
//   - 订阅的抓取/落盘/任务逻辑在 lib/subscriptions.mjs；本模块只负责条目数组的读写；
//   - 不读取/保存任何来源凭证（Pixiv Cookie 只在 lib/sources/pixiv.mjs 中按需读取，不落这里）。
//
// 条目 schema：
//   subscriptions: { id, source, target, name, user, enabled, intervalMin, lastSyncAt, lastError, createdAt, updatedAt }
//   preferences:   { id, kind: "like", source, sourceId, workId, subscriptionId, saved: true, likedAt, savedAt }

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
 * 每 profile 的来源订阅存储门面（条目数组读写 + 原子落盘）。
 * 业务校验/抓取/下载在 lib/subscriptions.mjs 与 lib/sources/pixiv.mjs；
 * 调用方负责串行化（Api 的 profile lock），本类只保证单次写入原子且先落盘后更新内存。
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
   * 某类条目数组的只读快照（深拷贝，防止调用方改动内存状态）。
   * @param {'sources'|'subscriptions'|'candidates'|'preferences'} kind
   * @returns {any[]}
   */
  snapshot(kind) {
    if (!FEED_KINDS.includes(kind)) throw new Error(`未知来源订阅存储类型：${kind}`);
    return structuredClone(this.items[kind]);
  }

  /**
   * 覆盖某类条目数组并原子落盘（先写盘成功再更新内存，避免写失败后内存与磁盘不一致）。
   * @param {'sources'|'subscriptions'|'candidates'|'preferences'} kind
   * @param {object[]} items
   * @returns {Promise<object[]>} 落盘后的深拷贝快照
   */
  async set(kind, items) {
    if (!FEED_KINDS.includes(kind)) throw new Error(`未知来源订阅存储类型：${kind}`);
    if (!Array.isArray(items)) throw new TypeError('set(kind, items) 需要数组');
    const clean = items.filter(isPlainObject).map((item) => ({ ...item }));
    await writeJsonAtomic(this.paths[kind], { schema: FEED_SCHEMA, items: clean });
    this.items[kind] = clean;
    return structuredClone(clean);
  }
}
